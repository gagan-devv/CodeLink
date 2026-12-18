package relay_test

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/gagan-devv/codelink/services/relay/internal/auth"
	"github.com/gagan-devv/codelink/services/relay/internal/config"
	"github.com/gagan-devv/codelink/services/relay/internal/relay"
	"github.com/gagan-devv/codelink/services/relay/internal/session"
	"github.com/gorilla/websocket"
)

func setupTestRelayWithMaxConns(t *testing.T, allowedOrigins []string, maxConns int) (*httptest.Server, *rsa.PrivateKey) {
	t.Helper()
	privKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("failed to generate rsa key: %v", err)
	}
	pubBytes, err := x509.MarshalPKIXPublicKey(&privKey.PublicKey)
	if err != nil {
		t.Fatalf("failed to marshal public key: %v", err)
	}
	pubPEM := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: pubBytes})

	validator, err := auth.NewValidator(string(pubPEM), "auth.codelink.io")
	if err != nil {
		t.Fatalf("failed to create validator: %v", err)
	}

	mgr := session.NewManagerWithMaxConns(maxConns)
	h := relay.NewHandler(mgr, validator, allowedOrigins)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/ws" {
			h.ServeHTTP(w, r)
			return
		}
		http.NotFound(w, r)
	}))

	return srv, privKey
}

func assertPolicyClose(t *testing.T, conn *websocket.Conn) {
	t.Helper()
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	for {
		_, _, err := conn.ReadMessage()
		if err == nil {
			continue
		}
		var closeErr *websocket.CloseError
		if !errors.As(err, &closeErr) {
			t.Fatalf("expected *websocket.CloseError, got %T: %v", err, err)
		}
		if closeErr.Code != websocket.ClosePolicyViolation {
			t.Fatalf("expected close code %d (ClosePolicyViolation), got %d (%s)",
				websocket.ClosePolicyViolation, closeErr.Code, closeErr.Text)
		}
		return
	}
}





func TestRelay_SecondHostRefusedAndClosed(t *testing.T) {
	srv, privKey := setupTestRelay(t, nil)
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"

	tok1 := generateTestJWT(t, privKey, "auth.codelink.io", "sess-dup-host", auth.RoleHost)
	conn1, _, err := websocket.DefaultDialer.Dial(wsURL+"?token="+tok1, nil)
	if err != nil {
		t.Fatalf("first host dial failed: %v", err)
	}
	defer conn1.Close()

	tok2 := generateTestJWT(t, privKey, "auth.codelink.io", "sess-dup-host", auth.RoleHost)
	conn2, _, err := websocket.DefaultDialer.Dial(wsURL+"?token="+tok2, nil)
	if err != nil {
		t.Fatalf("second host dial failed before register close: %v", err)
	}
	defer conn2.Close()

	assertPolicyClose(t, conn2)
}

func TestRelay_FifthClientRefusedAndClosed(t *testing.T) {
	srv, privKey := setupTestRelay(t, nil)
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"

	for i := 0; i < session.MaxClientsPerSession; i++ {
		tok := generateTestJWT(t, privKey, "auth.codelink.io", "sess-clients", auth.RoleClient)
		conn, _, err := websocket.DefaultDialer.Dial(wsURL+"?token="+tok, nil)
		if err != nil {
			t.Fatalf("client %d dial failed: %v", i+1, err)
		}
		defer conn.Close()
	}

	tok5 := generateTestJWT(t, privKey, "auth.codelink.io", "sess-clients", auth.RoleClient)
	conn5, _, err := websocket.DefaultDialer.Dial(wsURL+"?token="+tok5, nil)
	if err != nil {
		t.Fatalf("fifth client dial failed before register close: %v", err)
	}
	defer conn5.Close()

	assertPolicyClose(t, conn5)
}

func TestRelay_MaxTotalConnectionsCap(t *testing.T) {
	srv, privKey := setupTestRelayWithMaxConns(t, nil, 2)
	defer srv.Close()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"

	tok1 := generateTestJWT(t, privKey, "auth.codelink.io", "sess-cap-1", auth.RoleHost)
	conn1, _, err := websocket.DefaultDialer.Dial(wsURL+"?token="+tok1, nil)
	if err != nil {
		t.Fatalf("conn1 dial failed: %v", err)
	}
	defer conn1.Close()

	tok2 := generateTestJWT(t, privKey, "auth.codelink.io", "sess-cap-2", auth.RoleHost)
	conn2, _, err := websocket.DefaultDialer.Dial(wsURL+"?token="+tok2, nil)
	if err != nil {
		t.Fatalf("conn2 dial failed: %v", err)
	}
	defer conn2.Close()

	tok3 := generateTestJWT(t, privKey, "auth.codelink.io", "sess-cap-3", auth.RoleHost)
	conn3, _, err := websocket.DefaultDialer.Dial(wsURL+"?token="+tok3, nil)
	if err != nil {
		t.Fatalf("conn3 dial failed before register close: %v", err)
	}
	defer conn3.Close()

	assertPolicyClose(t, conn3)
}

func TestRelay_ConfigMaxConnections(t *testing.T) {
	t.Setenv("REDIS_URL", "redis://localhost:6379")
	t.Setenv("AUTH_PUBLIC_KEY_PEM", "pem")
	_ = os.Unsetenv("RELAY_MAX_CONNECTIONS")

	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("unexpected config error: %v", err)
	}
	if cfg.MaxConnections != config.DefaultMaxConnections {
		t.Errorf("expected default MaxConnections %d, got %d", config.DefaultMaxConnections, cfg.MaxConnections)
	}

	t.Setenv("RELAY_MAX_CONNECTIONS", "500")
	cfg, err = config.Load()
	if err != nil {
		t.Fatalf("unexpected config error: %v", err)
	}
	if cfg.MaxConnections != 500 {
		t.Errorf("expected MaxConnections 500, got %d", cfg.MaxConnections)
	}
}
