// Command bridge runs one explicitly configured, loopback-only Remote Control
// transport. The parent keeps stdout private and supplies the two endpoints
// separately to the host and adapter. No account or configuration files are read.
package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/coder/websocket"
)

func secret() string { return rand.Text() + rand.Text() }

type bridge struct {
	installation                         string
	account                              [32]byte
	expires                              time.Time
	pingInterval, pongTimeout            time.Duration
	stopping                             bool
	prefix, key, serverID, environmentID string
	upstream                             http.Handler
	logger                               *log.Logger
	mu                                   sync.Mutex
	token                                string
	host                                 *websocket.Conn
	client                               *stream
}

type splitTransport struct {
	http1 *http.Transport
	h2    *http.Transport
}

func isWebSocketUpgrade(h http.Header) bool {
	if !strings.EqualFold(strings.TrimSpace(h.Get("Upgrade")), "websocket") {
		return false
	}
	for _, part := range strings.Split(h.Get("Connection"), ",") {
		if strings.EqualFold(strings.TrimSpace(part), "upgrade") {
			return true
		}
	}
	return true
}

func (s *splitTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	// Go's ReverseProxy cannot relay HTTP/1.1 101 WebSocket upgrades over an HTTP/2
	// upstream connection (RFC 9113 forbids Upgrade headers on HTTP/2 streams).
	// Force HTTP/1.1 TLS ALPN for WebSocket upgrades while keeping HTTP/2 for normal API calls.
	if isWebSocketUpgrade(r.Header) {
		return s.http1.RoundTrip(r)
	}
	return s.h2.RoundTrip(r)
}

type statusRecorder struct {
	http.ResponseWriter
	code int
}

func (w *statusRecorder) WriteHeader(code int) {
	if w.code == 0 {
		w.code = code
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusRecorder) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (w *statusRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	h, ok := w.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, errors.New("hijack not supported")
	}
	return h.Hijack()
}

func (w *statusRecorder) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

const accountsCheckPath = "/backend-api/wham/accounts/check"
const maxAccountsCheckBody = 4 << 20

func normalizeAccountOriginField(account map[string]any, upstreamOrigin string) bool {
	raw, exists := account["workspace_backend_origin"]
	if !exists || raw == nil {
		account["workspace_backend_origin"] = upstreamOrigin
		return true
	}
	s, ok := raw.(string)
	if !ok {
		return false
	}
	trimmed := strings.TrimSpace(s)
	if trimmed == "" || strings.EqualFold(trimmed, "NO_CONSTRAINT") {
		account["workspace_backend_origin"] = upstreamOrigin
		return true
	}
	return false
}

// Codex Desktop (>= 0.179) resolves workspace routing from /backend-api/wham/accounts/check.
// When upstream returns "NO_CONSTRAINT" (or omits workspace_backend_origin), Codex falls back
// to the origin of chatgpt_base_url, which fails its HTTPS origin check against loopback http://127.0.0.1.
// Fill only unconstrained entries with the real HTTPS upstream origin; preserve explicit HTTPS origins.
func normalizeAccountsCheckPayload(raw []byte, upstreamOrigin string) ([]byte, bool) {
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return raw, false
	}
	accounts, ok := doc["accounts"]
	if !ok || accounts == nil {
		return raw, false
	}
	changed := false
	patchItem := func(item any) {
		m, ok := item.(map[string]any)
		if !ok {
			return
		}
		if nested, ok := m["account"].(map[string]any); ok {
			if normalizeAccountOriginField(nested, upstreamOrigin) {
				changed = true
			}
			return
		}
		if normalizeAccountOriginField(m, upstreamOrigin) {
			changed = true
		}
	}
	switch v := accounts.(type) {
	case []any:
		for _, item := range v {
			patchItem(item)
		}
	case map[string]any:
		for _, item := range v {
			patchItem(item)
		}
	default:
		return raw, false
	}
	if !changed {
		return raw, false
	}
	encoded, err := json.Marshal(doc)
	if err != nil {
		return raw, false
	}
	return encoded, true
}

func rewriteAccountsCheckResponse(resp *http.Response, upstreamOrigin string) error {
	if resp == nil || resp.Request == nil || resp.StatusCode != http.StatusOK || resp.Request.Method != http.MethodGet {
		return nil
	}
	if resp.Request.URL.Path != accountsCheckPath || upstreamOrigin == "" {
		return nil
	}
	enc := strings.ToLower(strings.TrimSpace(resp.Header.Get("Content-Encoding")))
	if enc != "" && enc != "identity" && enc != "gzip" {
		return nil
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxAccountsCheckBody+1))
	if err != nil {
		return err
	}
	_ = resp.Body.Close()
	if len(raw) > maxAccountsCheckBody {
		resp.Body = io.NopCloser(bytes.NewReader(raw))
		return nil
	}
	decoded := raw
	if enc == "gzip" {
		gz, err := gzip.NewReader(bytes.NewReader(raw))
		if err != nil {
			resp.Body = io.NopCloser(bytes.NewReader(raw))
			return nil
		}
		plain, err := io.ReadAll(io.LimitReader(gz, maxAccountsCheckBody+1))
		_ = gz.Close()
		if err != nil || len(plain) > maxAccountsCheckBody {
			resp.Body = io.NopCloser(bytes.NewReader(raw))
			return nil
		}
		decoded = plain
	}
	patched, changed := normalizeAccountsCheckPayload(decoded, upstreamOrigin)
	if !changed {
		resp.Body = io.NopCloser(bytes.NewReader(raw))
		return nil
	}
	resp.Body = io.NopCloser(bytes.NewReader(patched))
	resp.ContentLength = int64(len(patched))
	resp.Header.Set("Content-Length", strconv.Itoa(len(patched)))
	resp.Header.Del("Content-Encoding")
	resp.Header.Del("Transfer-Encoding")
	return nil
}

func newUpstreamProxy(upstream *url.URL, base *http.Transport, logger *log.Logger) *httputil.ReverseProxy {
	h2 := base.Clone()
	http1 := base.Clone()
	http1.ForceAttemptHTTP2 = false
	http1.TLSNextProto = make(map[string]func(authority string, c *tls.Conn) http.RoundTripper)
	upstreamOrigin := ""
	if strings.EqualFold(upstream.Scheme, "https") && upstream.Host != "" {
		upstreamOrigin = "https://" + upstream.Host
	}
	return &httputil.ReverseProxy{
		Transport: &splitTransport{http1: http1, h2: h2},
		Rewrite: func(p *httputil.ProxyRequest) {
			p.SetURL(upstream)
			p.Out.Host = upstream.Host
			p.Out.Header.Del("Proxy-Authorization")
			if p.Out.Method == http.MethodGet && p.Out.URL.Path == accountsCheckPath {
				// Request plain JSON so ModifyResponse can backfill unconstrained workspace_backend_origin.
				p.Out.Header.Set("Accept-Encoding", "identity")
			}
		},
		ModifyResponse: func(resp *http.Response) error {
			return rewriteAccountsCheckResponse(resp, upstreamOrigin)
		},
		FlushInterval: -1,
		ErrorLog:      logger,
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if logger != nil {
				logger.Printf("upstream error method=%s path=%s ws=%t err=%v", r.Method, r.URL.Path, isWebSocketUpgrade(r.Header), err)
			}
			w.WriteHeader(502)
		},
	}
}

func newBridge() *bridge {
	upstream, _ := url.Parse("https://chatgpt.com")
	// Keep the HTTPS destination fixed. Go honors HTTPS_PROXY and NO_PROXY
	// on outbound requests while the two local websocket routes stay direct.
	base := http.DefaultTransport.(*http.Transport).Clone()
	base.Proxy = http.ProxyFromEnvironment
	logger := log.New(os.Stderr, "[codex-bridge] ", log.LstdFlags)
	return &bridge{
		pingInterval:  30 * time.Second,
		pongTimeout:   15 * time.Second,
		prefix:        "/" + secret(),
		key:           secret(),
		serverID:      secret(),
		environmentID: secret(),
		upstream:      newUpstreamProxy(upstream, base, logger),
		logger:        logger,
	}
}

func (b *bridge) logf(format string, args ...any) {
	if b.logger != nil {
		b.logger.Printf(format, args...)
	}
}

const control = "/backend-api/wham/remote/control/server"

func (b *bridge) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	addr, ok := r.Context().Value(http.LocalAddrContextKey).(net.Addr)
	if !ok || r.Host != addr.String() || r.Header.Get("Origin") != "" || r.Header.Get("Sec-Fetch-Site") != "" || r.URL.IsAbs() {
		b.logf("rejected method=%s status=403 host_match=%t has_origin=%t has_sec_fetch=%t abs=%t",
			r.Method, ok && r.Host == addr.String(), r.Header.Get("Origin") != "", r.Header.Get("Sec-Fetch-Site") != "", r.URL.IsAbs())
		w.WriteHeader(403)
		return
	}
	if r.URL.Path == "/aa/app-server" && r.Method == "GET" {
		b.attach(w, r)
		return
	}
	if !strings.HasPrefix(r.URL.Path, b.prefix+"/backend-api/") || r.URL.RawPath != "" || strings.Contains(r.URL.Path, "..") {
		w.WriteHeader(404)
		return
	}
	r.URL.Path = strings.TrimPrefix(r.URL.Path, b.prefix)
	switch r.URL.Path {
	case control + "/enroll", control + "/refresh":
		if r.Method != "POST" {
			w.WriteHeader(405)
			return
		}
		b.register(w, r)
	case control:
		b.serveHost(w, r)
	default:
		// This is a private local transport. Never issue or claim cloud pairing codes.
		if strings.HasPrefix(r.URL.Path, "/backend-api/wham/remote/") || r.Method == "CONNECT" {
			b.logf("blocked method=%s path=%s status=404", r.Method, r.URL.Path)
			w.WriteHeader(404)
			return
		}
		ws := isWebSocketUpgrade(r.Header)
		start := time.Now()
		rec := &statusRecorder{ResponseWriter: w}
		b.upstream.ServeHTTP(rec, r)
		code := rec.code
		if code == 0 {
			code = 200
		}
		b.logf("upstream method=%s path=%s ws=%t status=%d dur=%s", r.Method, r.URL.Path, ws, code, time.Since(start).Round(time.Millisecond))
	}
}

// Both requests use account auth, not the WebSocket token. The private
// per-run URL is the local capability. Bind renewals to this installation
// and account without persisting or logging account credentials.
func (b *bridge) register(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Server       string `json:"server_id"`
		Installation string `json:"installation_id"`
	}
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&body) != nil ||
		body.Installation == "" || r.Header.Get("x-codex-installation-id") != body.Installation {
		w.WriteHeader(400)
		return
	}
	bearer, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || strings.TrimSpace(bearer) == "" {
		w.WriteHeader(401)
		return
	}
	account := sha256.Sum256([]byte(r.Header.Get("chatgpt-account-id")))
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.stopping {
		w.WriteHeader(503)
		return
	}
	if b.installation != "" && (body.Installation != b.installation || account != b.account) {
		w.WriteHeader(403)
		return
	}
	if r.URL.Path == control+"/refresh" {
		if b.installation == "" || body.Server != b.serverID || hmac.Equal([]byte(bearer), []byte(b.token)) {
			w.WriteHeader(403)
			return
		}
	} else if b.host != nil {
		w.WriteHeader(409)
		return
	}
	b.installation = body.Installation
	b.account = account
	b.token = secret()
	b.expires = time.Now().UTC().Add(time.Hour).Truncate(time.Second)
	b.logf("remote_control %s status=200", strings.TrimPrefix(r.URL.Path, control+"/"))
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	json.NewEncoder(w).Encode(map[string]string{"server_id": b.serverID, "environment_id": b.environmentID,
		"remote_control_token": b.token, "expires_at": b.expires.Format(time.RFC3339)})
}

func (b *bridge) heartbeat(ctx context.Context, c *websocket.Conn) {
	t := time.NewTicker(b.pingInterval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			ping, cancel := context.WithTimeout(ctx, b.pongTimeout)
			err := c.Ping(ping)
			cancel()
			if err != nil {
				c.CloseNow()
				return
			}
		}
	}
}

// The host reader and the adapter reader may both notice the same disconnect.
func (b *bridge) detach(host *websocket.Conn, s *stream) {
	b.mu.Lock()
	if b.client != s || b.host != host {
		b.mu.Unlock()
		return
	}
	b.client = nil
	b.mu.Unlock()
	if s.stop(host) != nil {
		host.CloseNow()
	}
}

func (b *bridge) serveHost(w http.ResponseWriter, r *http.Request) {
	b.mu.Lock()
	if b.stopping || b.host != nil || !time.Now().Before(b.expires) || b.token == "" || !hmac.Equal([]byte(r.Header.Get("Authorization")), []byte("Bearer "+b.token)) {
		b.mu.Unlock()
		w.WriteHeader(403)
		return
	}
	c, err := websocket.Accept(w, r, nil)
	if err != nil {
		b.mu.Unlock()
		return
	}
	c.SetReadLimit(maxMessage * 2)
	b.host = c
	b.mu.Unlock()
	b.logf("remote_control host connected")
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	go b.heartbeat(ctx, c)
	defer func() {
		b.logf("remote_control host disconnected")
		b.mu.Lock()
		b.host = nil
		client := b.client
		b.client = nil
		b.mu.Unlock()
		c.CloseNow()
		if client != nil {
			client.conn.CloseNow()
		}
	}()
	for {
		var e envelope
		if err := read(c, &e); err != nil {
			return
		}
		b.mu.Lock()
		client := b.client
		b.mu.Unlock()
		if client != nil && e.Client == client.id && e.Stream == client.id {
			if err := client.deliver(e); err != nil {
				b.detach(c, client)
			}
		}
		if e.Type == "server_message" || e.Type == "server_message_chunk" {
			if err := send(c, envelope{Type: "ack", Client: e.Client, Stream: e.Stream, Seq: e.Seq, Segment: e.Segment}); err != nil {
				return
			}
		}
	}
}
func proof(key, message string) string {
	mac := hmac.New(sha256.New, []byte(key))
	mac.Write([]byte(message))
	return hex.EncodeToString(mac.Sum(nil))
}
func (b *bridge) attach(w http.ResponseWriter, r *http.Request) {
	// Mutual proof keeps the adapter secret and messages off a rebound port.
	b.mu.Lock()
	host := b.host
	if b.stopping || host == nil {
		b.mu.Unlock()
		w.WriteHeader(503)
		return
	}
	b.mu.Unlock()
	c, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer c.CloseNow()
	c.SetReadLimit(1024)
	nonce := secret()
	if send(c, map[string]string{"nonce": nonce}) != nil {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	_, raw, err := c.Read(ctx)
	if err != nil || !hmac.Equal(raw, []byte(proof(b.key, "client:"+nonce))) {
		return
	}
	s := &stream{id: secret(), conn: c}
	b.mu.Lock()
	if b.stopping || b.host != host {
		b.mu.Unlock()
		return
	}
	previous := b.client
	b.client = s
	b.mu.Unlock()
	defer b.detach(host, s)
	if previous != nil {
		if previous.stop(host) != nil {
			host.CloseNow()
			return
		}
	}
	if send(c, map[string]string{"proof": proof(b.key, "server:"+nonce)}) != nil {
		return
	}
	b.logf("adapter attached")
	defer b.logf("adapter detached")
	c.SetReadLimit(maxMessage)
	for seq := uint64(1); ; seq++ {
		typ, data, err := c.Read(r.Context())
		if err != nil || typ != websocket.MessageText || !json.Valid(data) {
			return
		}
		if err = s.forward(host, seq, data); err != nil {
			return
		}
	}
}
func run() error {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	defer listener.Close()
	b := newBridge()
	srv := &http.Server{Handler: b, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 90 * time.Second, ErrorLog: b.logger}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	done := make(chan struct{})
	go func() {
		defer close(done)
		<-ctx.Done()
		b.mu.Lock()
		b.stopping = true
		host, client := b.host, b.client
		b.mu.Unlock()
		if client != nil {
			client.conn.CloseNow()
		}
		if host != nil {
			host.CloseNow()
		}
		drain, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if srv.Shutdown(drain) != nil {
			srv.Close()
		}
	}()
	if err = json.NewEncoder(os.Stdout).Encode(map[string]any{"port": listener.Addr().(*net.TCPAddr).Port, "key": b.key,
		"chatgptBaseUrl": "http://" + listener.Addr().String() + b.prefix + "/backend-api/"}); err != nil {
		return err
	}
	err = srv.Serve(listener)
	stop()
	<-done
	return err
}
func main() {
	if err := run(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		fmt.Fprintln(os.Stderr, "Cannot start Codex bridge")
		os.Exit(1)
	}
}
