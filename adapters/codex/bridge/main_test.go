package main

import (
	"context"
	"encoding/json"
	"github.com/coder/websocket"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestBridge(t *testing.T) {
	b := newBridge()
	b.upstream = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/backend-api/wham/usage" {
			t.Error("unexpected forwarded route")
		}
		w.WriteHeader(204)
	})
	srv := httptest.NewServer(b)
	defer srv.Close()
	check := func(path, origin string, want int) {
		t.Helper()
		r, _ := http.NewRequest("GET", srv.URL+path, nil)
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		resp, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != want {
			t.Fatal(resp.StatusCode, want)
		}
	}
	check("/aa/app-server", "", 503)
	check("/aa/app-server", "null", 403)
	check(control+"/enroll", "", 404)
	check(b.prefix+control+"/pair", "", 404)
	check(b.prefix+control, "", 403)
	check(b.prefix+"/backend-api/wham/usage", "", 204)
	resp, err := http.Post(srv.URL+b.prefix+control+"/enroll", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	var reg map[string]string
	json.NewDecoder(resp.Body).Decode(&reg)
	resp.Body.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	dial := func(path, token string) *websocket.Conn {
		t.Helper()
		c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http")+path, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": []string{"Bearer " + token}}})
		if err != nil {
			t.Fatal(err)
		}
		c.SetReadLimit(maxMessage)
		t.Cleanup(func() { c.CloseNow() })
		return c
	}
	host := dial(b.prefix+control, reg["remote_control_token"])
	for _, key := range []string{"invalid", b.key} {
		c := dial("/aa/app-server", "")
		var auth map[string]string
		if read(c, &auth) != nil {
			t.Fatal("no challenge")
		}
		nonce := auth["nonce"]
		c.Write(ctx, websocket.MessageText, []byte(proof(key, "client:"+nonce)))
		if key != b.key {
			if read(c, &auth) == nil {
				t.Fatal("accepted invalid proof")
			}
			continue
		}
		if read(c, &auth) != nil || auth["proof"] != proof(key, "server:"+nonce) {
			t.Fatal("bad proof")
		}
		req := `{"id":1,"method":"initialize"}`
		c.Write(ctx, websocket.MessageText, []byte(req))
		var e envelope
		if err := read(host, &e); err != nil || string(e.Message) != req || e.Seq != 1 {
			t.Fatal("bad client envelope")
		}
		answer := `{"id":1,"result":{}}`
		e.Type = "server_message_chunk"
		e.Message = nil
		e.Size = len(answer)
		e.Count = 2
		for i, part := range []string{answer[:6], answer[6:]} {
			e.Segment = &i
			e.Chunk = []byte(part)
			if err := send(host, e); err != nil {
				t.Fatal(err)
			}
			var ack envelope
			if read(host, &ack) != nil || ack.Type != "ack" || ack.Segment == nil || *ack.Segment != i {
				t.Fatal("bad ack")
			}
		}
		_, msg, err := c.Read(ctx)
		if err != nil || string(msg) != answer {
			t.Fatal("reassembly failed")
		}
		big := `{"text":"` + strings.Repeat("a", chunkSize) + `"}`
		if err := c.Write(ctx, websocket.MessageText, []byte(big)); err != nil {
			t.Fatal(err)
		}
		data := ""
		for i := 0; i < 2; i++ {
			var chunk envelope
			if read(host, &chunk) != nil || chunk.Seq != 2 || chunk.Segment == nil || *chunk.Segment != i {
				t.Fatal("bad segment")
			}
			data += string(chunk.Chunk)
		}
		if data != big {
			t.Fatal(io.ErrUnexpectedEOF)
		}
	}
}
