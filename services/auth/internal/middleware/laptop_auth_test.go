package middleware_test

import (
	"bytes"
	"context"
	gocrypto "crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gagan-devv/codelink/services/auth/internal/db"
	"github.com/gagan-devv/codelink/services/auth/internal/domain"
	"github.com/gagan-devv/codelink/services/auth/internal/middleware"
	"github.com/gagan-devv/codelink/services/auth/internal/repository"
	"github.com/gin-gonic/gin"
)

type mockLaptopLookup struct {
	laptops map[string]*domain.Laptop
}

func (m *mockLaptopLookup) GetByID(_ context.Context, id string) (*domain.Laptop, error) {
	l, ok := m.laptops[id]
	if !ok {
		return nil, repository.ErrLaptopNotFound
	}
	return l, nil
}

type memoryNonceStore struct {
	mu      sync.Mutex
	entries map[string]time.Duration
}

func newMemoryNonceStore() *memoryNonceStore {
	return &memoryNonceStore{entries: make(map[string]time.Duration)}
}

func (s *memoryNonceStore) ClaimNonce(_ context.Context, key string, ttl time.Duration) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, exists := s.entries[key]; exists {
		return false, nil
	}
	s.entries[key] = ttl
	return true, nil
}

func generateTestRSAKeyPair(t *testing.T) (*rsa.PrivateKey, string) {
	t.Helper()
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("failed to generate RSA key: %v", err)
	}
	pubBytes, err := x509.MarshalPKIXPublicKey(&priv.PublicKey)
	if err != nil {
		t.Fatalf("failed to marshal public key: %v", err)
	}
	pubPEM := string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: pubBytes}))
	return priv, pubPEM
}

func randomHexNonce(t *testing.T) string {
	t.Helper()
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		t.Fatalf("failed to generate nonce: %v", err)
	}
	return hex.EncodeToString(b)
}

func signCanonicalV2(t *testing.T, priv *rsa.PrivateKey, method, path, tsMs, nonce string, body []byte) string {
	t.Helper()
	canonical := middleware.BuildCanonicalRequestString(method, path, tsMs, nonce, body)
	digest := sha256.Sum256([]byte(canonical))
	sig, err := rsa.SignPKCS1v15(rand.Reader, priv, gocrypto.SHA256, digest[:])
	if err != nil {
		t.Fatalf("failed to sign canonical string: %v", err)
	}
	return base64.StdEncoding.EncodeToString(sig)
}

func newSignedRequest(t *testing.T, priv *rsa.PrivateKey, laptopID, method, targetURL, signPath, tsMs, nonce string, body []byte) *http.Request {
	t.Helper()
	req := httptest.NewRequest(method, targetURL, bytes.NewReader(body))
	sig := signCanonicalV2(t, priv, method, signPath, tsMs, nonce, body)
	req.Header.Set("X-Laptop-Id", laptopID)
	req.Header.Set("X-Laptop-Sig", sig)
	req.Header.Set("X-Laptop-Ts", tsMs)
	req.Header.Set("X-Laptop-Nonce", nonce)
	return req
}

func TestLaptopAuth_MissingHeaders(t *testing.T) {
	gin.SetMode(gin.TestMode)

	var logBuf bytes.Buffer
	log.SetOutput(&logBuf)
	defer log.SetOutput(os.Stderr)

	r := gin.New()
	r.Use(middleware.LaptopAuth(nil, nil))
	r.POST("/v1/sessions", func(c *gin.Context) {
		c.String(http.StatusOK, "ok")
	})

	t.Run("missing all headers returns 401 with missing field reason", func(t *testing.T) {
		logBuf.Reset()
		req := httptest.NewRequest("POST", "/v1/sessions", strings.NewReader(`{}`))
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)

		if w.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401, got %d", w.Code)
		}

		var resp map[string]string
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatalf("failed to parse json response: %v", err)
		}
		if resp["reason"] != "missing field" {
			t.Errorf("expected reason 'missing field', got %q", resp["reason"])
		}

		logOutput := logBuf.String()
		if !strings.Contains(logOutput, "status=401") || !strings.Contains(logOutput, "reason=missing field") {
			t.Errorf("expected log to contain status=401 and reason=missing field: %s", logOutput)
		}
		if !strings.Contains(logOutput, "laptopId=(none)") {
			t.Errorf("expected log to contain laptopId=(none): %s", logOutput)
		}
	})

	t.Run("missing timestamp or nonce header returns 401 with laptopId in log", func(t *testing.T) {
		logBuf.Reset()
		req := httptest.NewRequest("POST", "/v1/sessions", strings.NewReader(`{}`))
		req.Header.Set("X-Laptop-Id", "lap-test-123")
		req.Header.Set("X-Laptop-Sig", "ZmFrZXNpZw==")
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)

		if w.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401, got %d", w.Code)
		}

		var resp map[string]string
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatalf("failed to parse json response: %v", err)
		}
		if resp["reason"] != "missing field" {
			t.Errorf("expected reason 'missing field', got %q", resp["reason"])
		}

		logOutput := logBuf.String()
		if !strings.Contains(logOutput, "laptopId=lap-test-123") {
			t.Errorf("expected log to contain laptopId=lap-test-123: %s", logOutput)
		}
	})
}

func TestLaptopAuth_RequestSigningV2(t *testing.T) {
	gin.SetMode(gin.TestMode)

	privA, pubA := generateTestRSAKeyPair(t)
	privB, pubB := generateTestRSAKeyPair(t)

	laptops := &mockLaptopLookup{
		laptops: map[string]*domain.Laptop{
			"lap-A": {ID: "lap-A", PublicKeyPEM: pubA},
			"lap-B": {ID: "lap-B", PublicKeyPEM: pubB},
		},
	}

	setupRouter := func(store middleware.NonceStore) *gin.Engine {
		r := gin.New()
		r.Use(middleware.LaptopAuth(laptops, store))
		r.POST("/v1/sessions", func(c *gin.Context) {
			c.String(http.StatusOK, "created")
		})
		r.POST("/v1/sessions/:id/companion-token", func(c *gin.Context) {
			c.String(http.StatusOK, "token")
		})
		r.DELETE("/v1/sessions/:id", func(c *gin.Context) {
			c.String(http.StatusOK, "deleted")
		})
		return r
	}

	t.Run("fresh signature over right method, path, timestamp and body is accepted", func(t *testing.T) {
		store := newMemoryNonceStore()
		r := setupRouter(store)

		ts := strconv.FormatInt(time.Now().UnixMilli(), 10)
		nonce := randomHexNonce(t)
		body := []byte(`{"laptopId":"lap-A","requestedAt":1700000000000}`)
		req := newSignedRequest(t, privA, "lap-A", "POST", "/v1/sessions?foo=bar", "/v1/sessions", ts, nonce, body)
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)

		if w.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
		}

		expectedKey := "laptop_nonce:lap-A:" + nonce
		ttl, ok := store.entries[expectedKey]
		if !ok {
			t.Fatalf("expected nonce stored under key %q, got keys: %v", expectedKey, store.entries)
		}
		if ttl != 600*time.Second {
			t.Errorf("expected nonce TTL 600s, got %v", ttl)
		}
	})

	t.Run("same signature replayed a second time is rejected 401 on the nonce", func(t *testing.T) {
		store := newMemoryNonceStore()
		r := setupRouter(store)

		ts := strconv.FormatInt(time.Now().UnixMilli(), 10)
		nonce := randomHexNonce(t)
		body := []byte(`{}`)

		req1 := newSignedRequest(t, privA, "lap-A", "POST", "/v1/sessions/sess_abc/companion-token", "/v1/sessions/sess_abc/companion-token", ts, nonce, body)
		w1 := httptest.NewRecorder()
		r.ServeHTTP(w1, req1)
		if w1.Code != http.StatusOK {
			t.Fatalf("first request expected 200, got %d: %s", w1.Code, w1.Body.String())
		}

		req2 := newSignedRequest(t, privA, "lap-A", "POST", "/v1/sessions/sess_abc/companion-token", "/v1/sessions/sess_abc/companion-token", ts, nonce, body)
		w2 := httptest.NewRecorder()
		r.ServeHTTP(w2, req2)
		if w2.Code != http.StatusUnauthorized {
			t.Fatalf("replayed request expected 401, got %d: %s", w2.Code, w2.Body.String())
		}

		var resp map[string]string
		if err := json.Unmarshal(w2.Body.Bytes(), &resp); err != nil {
			t.Fatalf("parse json: %v", err)
		}
		if resp["reason"] != "reused nonce" {
			t.Errorf("expected reason 'reused nonce', got %q", resp["reason"])
		}
	})

	t.Run("timestamp 301 seconds old and 301 seconds in the future are both rejected", func(t *testing.T) {
		store := newMemoryNonceStore()
		r := setupRouter(store)

		oldTs := strconv.FormatInt(time.Now().Add(-301*time.Second).UnixMilli(), 10)
		reqOld := newSignedRequest(t, privA, "lap-A", "POST", "/v1/sessions", "/v1/sessions", oldTs, randomHexNonce(t), []byte(`{}`))
		wOld := httptest.NewRecorder()
		r.ServeHTTP(wOld, reqOld)
		if wOld.Code != http.StatusUnauthorized {
			t.Fatalf("301s old request expected 401, got %d", wOld.Code)
		}
		var respOld map[string]string
		if err := json.Unmarshal(wOld.Body.Bytes(), &respOld); err != nil {
			t.Fatalf("parse json: %v", err)
		}
		if respOld["reason"] != "timestamp expired" {
			t.Errorf("expected reason 'timestamp expired', got %q", respOld["reason"])
		}

		futureTs := strconv.FormatInt(time.Now().Add(301*time.Second).UnixMilli(), 10)
		reqFuture := newSignedRequest(t, privA, "lap-A", "POST", "/v1/sessions", "/v1/sessions", futureTs, randomHexNonce(t), []byte(`{}`))
		wFuture := httptest.NewRecorder()
		r.ServeHTTP(wFuture, reqFuture)
		if wFuture.Code != http.StatusUnauthorized {
			t.Fatalf("301s future request expected 401, got %d", wFuture.Code)
		}
		var respFuture map[string]string
		if err := json.Unmarshal(wFuture.Body.Bytes(), &respFuture); err != nil {
			t.Fatalf("parse json: %v", err)
		}
		if respFuture["reason"] != "timestamp expired" {
			t.Errorf("expected reason 'timestamp expired', got %q", respFuture["reason"])
		}
	})

	t.Run("signature minted for one path is rejected when sent to a different path", func(t *testing.T) {
		store := newMemoryNonceStore()
		r := setupRouter(store)

		ts := strconv.FormatInt(time.Now().UnixMilli(), 10)
		nonce := randomHexNonce(t)
		req := newSignedRequest(
			t,
			privA,
			"lap-A",
			"POST",
			"/v1/sessions/sess_other/companion-token",
			"/v1/sessions/sess_abc/companion-token",
			ts,
			nonce,
			[]byte(`{}`),
		)
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)

		if w.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401 for mismatched path, got %d", w.Code)
		}
		var resp map[string]string
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatalf("parse json: %v", err)
		}
		if resp["reason"] != "bad signature" {
			t.Errorf("expected reason 'bad signature', got %q", resp["reason"])
		}
	})

	t.Run("signature minted for one body is rejected with a different body", func(t *testing.T) {
		store := newMemoryNonceStore()
		r := setupRouter(store)

		ts := strconv.FormatInt(time.Now().UnixMilli(), 10)
		nonce := randomHexNonce(t)
		req := httptest.NewRequest("POST", "/v1/sessions", strings.NewReader(`{"laptopId":"lap-A","tampered":true}`))
		sig := signCanonicalV2(t, privA, "POST", "/v1/sessions", ts, nonce, []byte(`{"laptopId":"lap-A"}`))
		req.Header.Set("X-Laptop-Id", "lap-A")
		req.Header.Set("X-Laptop-Sig", sig)
		req.Header.Set("X-Laptop-Ts", ts)
		req.Header.Set("X-Laptop-Nonce", nonce)

		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)

		if w.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401 for mismatched body, got %d", w.Code)
		}
		var resp map[string]string
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatalf("parse json: %v", err)
		}
		if resp["reason"] != "bad signature" {
			t.Errorf("expected reason 'bad signature', got %q", resp["reason"])
		}
	})

	t.Run("nonce from laptop A cannot be spent by laptop B", func(t *testing.T) {
		store := newMemoryNonceStore()
		r := setupRouter(store)

		sharedNonce := randomHexNonce(t)
		ts := strconv.FormatInt(time.Now().UnixMilli(), 10)

		// Laptop A uses sharedNonce -> accepted
		reqA := newSignedRequest(t, privA, "lap-A", "DELETE", "/v1/sessions/sess_1", "/v1/sessions/sess_1", ts, sharedNonce, []byte(``))
		wA := httptest.NewRecorder()
		r.ServeHTTP(wA, reqA)
		if wA.Code != http.StatusOK {
			t.Fatalf("laptop A expected 200, got %d: %s", wA.Code, wA.Body.String())
		}

		// Laptop B signs its own valid request with the same nonce string -> also accepted (keyed per laptop ID)
		reqB := newSignedRequest(t, privB, "lap-B", "DELETE", "/v1/sessions/sess_2", "/v1/sessions/sess_2", ts, sharedNonce, []byte(``))
		wB := httptest.NewRecorder()
		r.ServeHTTP(wB, reqB)
		if wB.Code != http.StatusOK {
			t.Fatalf("laptop B expected 200 (separate nonce namespace), got %d: %s", wB.Code, wB.Body.String())
		}

		// Laptop B cannot use Laptop A's signature/nonce pair
		reqCross := newSignedRequest(t, privA, "lap-B", "DELETE", "/v1/sessions/sess_1", "/v1/sessions/sess_1", ts, randomHexNonce(t), []byte(``))
		wCross := httptest.NewRecorder()
		r.ServeHTTP(wCross, reqCross)
		if wCross.Code != http.StatusUnauthorized {
			t.Fatalf("cross-laptop signature expected 401, got %d", wCross.Code)
		}
	})

	t.Run("nonce store error fails closed with 503", func(t *testing.T) {
		errStore := &failingNonceStore{}
		r := setupRouter(errStore)

		ts := strconv.FormatInt(time.Now().UnixMilli(), 10)
		req := newSignedRequest(t, privA, "lap-A", "POST", "/v1/sessions", "/v1/sessions", ts, randomHexNonce(t), []byte(`{}`))
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)

		if w.Code != http.StatusServiceUnavailable {
			t.Fatalf("expected 503 when nonce store errors, got %d", w.Code)
		}
	})
}

type failingNonceStore struct{}

func (s *failingNonceStore) ClaimNonce(_ context.Context, _ string, _ time.Duration) (bool, error) {
	return false, errors.New("redis connection refused")
}

func TestLaptopAuth_WithDatabase(t *testing.T) {
	dsn := os.Getenv("TEST_POSTGRES_URL")
	if dsn == "" {
		dsn = "postgres://codelink:devpassword@localhost:5432/codelink"
	}
	pool, err := db.NewPostgresPool(context.Background(), dsn)
	if err != nil {
		t.Skipf("postgres unavailable, skipping db-dependent tests: %v", err)
	}
	defer pool.Close()

	repo := repository.NewLaptopRepository(pool)
	r := gin.New()
	r.Use(middleware.LaptopAuth(repo, newMemoryNonceStore()))
	r.POST("/v1/sessions", func(c *gin.Context) {
		c.String(http.StatusOK, "ok")
	})

	var logBuf bytes.Buffer
	log.SetOutput(&logBuf)
	defer log.SetOutput(os.Stderr)

	t.Run("unknown laptop returns 401 with laptop not found reason", func(t *testing.T) {
		logBuf.Reset()
		req := httptest.NewRequest("POST", "/v1/sessions", strings.NewReader(`{}`))
		req.Header.Set("X-Laptop-Id", "lap-doesnotexist-999")
		req.Header.Set("X-Laptop-Sig", "ZmFrZXNpZw==")
		req.Header.Set("X-Laptop-Ts", strconv.FormatInt(time.Now().UnixMilli(), 10))
		req.Header.Set("X-Laptop-Nonce", randomHexNonce(t))
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)

		if w.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401, got %d", w.Code)
		}

		var resp map[string]string
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatalf("failed to parse json response: %v", err)
		}
		if resp["reason"] != "laptop not found" {
			t.Errorf("expected reason 'laptop not found', got %q", resp["reason"])
		}

		logOutput := logBuf.String()
		if !strings.Contains(logOutput, "reason=laptop not found") {
			t.Errorf("expected log to contain reason=laptop not found: %s", logOutput)
		}
	})

	t.Run("malformed signature returns 401 with bad signature reason", func(t *testing.T) {
		logBuf.Reset()
		req := httptest.NewRequest("POST", "/v1/sessions", strings.NewReader(`{}`))
		req.Header.Set("X-Laptop-Id", "lap-test-exists")
		req.Header.Set("X-Laptop-Sig", "not-base64!@#$")
		req.Header.Set("X-Laptop-Ts", strconv.FormatInt(time.Now().UnixMilli(), 10))
		req.Header.Set("X-Laptop-Nonce", randomHexNonce(t))
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)

		if w.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401, got %d", w.Code)
		}

		var resp map[string]string
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatalf("failed to parse json response: %v", err)
		}
		if resp["reason"] != "laptop not found" && resp["reason"] != "bad signature" {
			t.Errorf("expected reason 'laptop not found' or 'bad signature', got %q", resp["reason"])
		}
	})
}
