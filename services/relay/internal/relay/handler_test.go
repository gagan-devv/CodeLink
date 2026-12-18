package relay_test

import (
	"bytes"
	"log"
	"net/http"
	"strings"
	"testing"

	"github.com/gagan-devv/codelink/services/relay/internal/auth"
	"github.com/gorilla/websocket"
)

func TestRelay_TokenTransport_SubprotocolEchoed(t *testing.T) {
	srv, privKey := setupTestRelay(t, nil)
	defer srv.Close()

	token := generateTestJWT(t, privKey, "auth.codelink.io", "sess-subproto", auth.RoleHost)
	subproto := "codelink.jwt." + token
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"

	dialer := websocket.Dialer{
		Subprotocols: []string{subproto},
	}
	conn, resp, err := dialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("expected subprotocol handshake to succeed, got error: %v", err)
	}
	defer conn.Close()

	if resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("expected 101 Switching Protocols, got %d", resp.StatusCode)
	}
	if got := resp.Header.Get("Sec-WebSocket-Protocol"); got != subproto {
		t.Errorf("expected Sec-WebSocket-Protocol %q, got %q", subproto, got)
	}
	if got := conn.Subprotocol(); got != subproto {
		t.Errorf("expected conn.Subprotocol() %q, got %q", subproto, got)
	}
}

func TestRelay_TokenTransport_BearerHeader(t *testing.T) {
	srv, privKey := setupTestRelay(t, nil)
	defer srv.Close()

	token := generateTestJWT(t, privKey, "auth.codelink.io", "sess-bearer", auth.RoleHost)
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"

	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+token)

	conn, resp, err := websocket.DefaultDialer.Dial(wsURL, headers)
	if err != nil {
		t.Fatalf("expected bearer handshake to succeed, got error: %v", err)
	}
	defer conn.Close()

	if resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("expected 101 Switching Protocols, got %d", resp.StatusCode)
	}
	if got := resp.Header.Get("Sec-WebSocket-Protocol"); got != "" {
		t.Errorf("expected empty Sec-WebSocket-Protocol, got %q", got)
	}
}

func TestRelay_TokenTransport_QueryTokenRejectedByDefault(t *testing.T) {
	t.Setenv("RELAY_ALLOW_QUERY_TOKEN", "")
	srv, privKey := setupTestRelay(t, nil)
	defer srv.Close()

	token := generateTestJWT(t, privKey, "auth.codelink.io", "sess-query-off", auth.RoleHost)
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws?token=" + token

	conn, resp, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err == nil {
		conn.Close()
		t.Fatal("expected query token handshake to fail with 401, but it succeeded")
	}
	if resp == nil {
		t.Fatalf("expected HTTP response, got nil (err: %v)", err)
	}
	if resp.StatusCode != http.StatusUnauthorized {
		t.Errorf("expected 401 Unauthorized, got %d", resp.StatusCode)
	}
}

func TestRelay_TokenTransport_QueryTokenAllowedWithFlagAndLogsWarning(t *testing.T) {
	t.Setenv("RELAY_ALLOW_QUERY_TOKEN", "true")
	srv, privKey := setupTestRelay(t, nil)
	defer srv.Close()

	var logBuf bytes.Buffer
	origOut := log.Writer()
	log.SetOutput(&logBuf)
	defer log.SetOutput(origOut)

	token := generateTestJWT(t, privKey, "auth.codelink.io", "sess-query-on", auth.RoleHost)
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws?token=" + token

	conn, resp, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("expected query token handshake to succeed with RELAY_ALLOW_QUERY_TOKEN=true, got: %v", err)
	}
	defer conn.Close()

	if resp.StatusCode != http.StatusSwitchingProtocols {
		t.Errorf("expected 101 Switching Protocols, got %d", resp.StatusCode)
	}
	if !strings.Contains(logBuf.String(), "deprecated") {
		t.Errorf("expected deprecation warning in logs, got %q", logBuf.String())
	}
	if strings.Contains(logBuf.String(), token) {
		t.Errorf("deprecation log must not leak the JWT")
	}
}
