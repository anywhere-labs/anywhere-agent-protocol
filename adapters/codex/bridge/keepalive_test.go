package main

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"testing"
	"time"
)

// Simulate a Codex host that continues answering WebSocket control pings even
// after its per-client session has expired. Only JSON pings refresh that session.
func TestStreamKeepalive(t *testing.T) {
	b := newBridge()
	b.pingInterval = 100 * time.Millisecond
	srv := httptest.NewServer(b)
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	reg := register(t, srv, b, "enroll", "", "test", 200)
	host := dialPeer(t, ctx, srv, b.prefix+control, reg["remote_control_token"])
	first := adapterPeer(t, ctx, srv, b, host)
	receive := func(want string, id string) {
		t.Helper()
		_, raw, err := host.Read(ctx)
		if err != nil {
			t.Fatalf("expected %s: %v", want, err)
		}
		var e envelope
		if json.Unmarshal(raw, &e) != nil || e.Type != want || e.Stream != id || e.Client != id || e.Seq != 0 || e.Cursor != "" {
			t.Fatalf("expected %s on current stream, got %s", want, e.Type)
		}
	}
	pong := func(id, status string) {
		t.Helper()
		if err := send(host, map[string]string{"type": "pong", "client_id": id, "stream_id": id, "status": status}); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 4; i++ {
		receive("ping", first.Client)
		pong(first.Client, "active")
	}
	receive("ping", first.Client)
	pong(first.Client, "unknown")
	receive("client_closed", first.Client)
	// A delayed negative response for a previous client must not evict the new one.
	next := adapterPeer(t, ctx, srv, b, host)
	pong(first.Client, "unknown")
	receive("ping", next.Client)
	pong(next.Client, "active")
	// Drop JSON pongs while the host keeps answering transport pings.
	for i := 0; i < 3; i++ {
		receive("ping", next.Client)
	}
	receive("client_closed", next.Client)
	adapterPeer(t, ctx, srv, b, host)
}

func TestRefreshAfterBridgeRestart(t *testing.T) {
	before := newBridge()
	first := httptest.NewServer(before)
	defer first.Close()
	reg := register(t, first, before, "enroll", "", "desktop", 200)

	// The persisted service retains its IDs but no account or live enrollment.
	b := newBridge()
	b.serverID, b.environmentID = before.serverID, before.environmentID
	srv := httptest.NewServer(b)
	defer srv.Close()
	register(t, srv, b, "refresh", "different", "desktop", 403)
	register(t, srv, b, "refresh", reg["server_id"], "desktop", 404)
	next := register(t, srv, b, "enroll", "", "desktop", 200)
	if next["server_id"] != reg["server_id"] || next["remote_control_token"] == reg["remote_control_token"] {
		t.Fatal("expected the original server identity with a fresh token")
	}
	register(t, srv, b, "refresh", reg["server_id"], "other", 403)
	register(t, srv, b, "refresh", reg["server_id"], "desktop", 200)
}
