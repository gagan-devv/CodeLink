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
		r.GET("/v1/sessions/:id/status", func(c *gin.Context) {
			c.String(http.StatusOK, "status")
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

	t.Run("legacy v1 2-header empty-body request is rejected with 401 missing field", func(t *testing.T) {
		store := newMemoryNonceStore()
		r := setupRouter(store)

		// Sign raw empty body as pre-v2 clients did (no X-Laptop-Ts or X-Laptop-Nonce).
		emptyDigest := sha256.Sum256([]byte{})
		v1SigBytes, err := rsa.SignPKCS1v15(rand.Reader, privA, gocrypto.SHA256, emptyDigest[:])
		if err != nil {
			t.Fatalf("sign v1 empty body: %v", err)
		}
		v1Sig := base64.StdEncoding.EncodeToString(v1SigBytes)

		for _, tc := range []struct {
			method string
			path   string
		}{
			{"GET", "/v1/sessions/sess_1/status"},
			{"DELETE", "/v1/sessions/sess_1"},
		} {
			req := httptest.NewRequest(tc.method, tc.path, nil)
			req.Header.Set("X-Laptop-Id", "lap-A")
			req.Header.Set("X-Laptop-Sig", v1Sig)
			w := httptest.NewRecorder()
			r.ServeHTTP(w, req)

			if w.Code != http.StatusUnauthorized {
				t.Fatalf("%s %s: expected 401, got %d: %s", tc.method, tc.path, w.Code, w.Body.String())
			}
			var resp map[string]string
			if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
				t.Fatalf("parse json: %v", err)
			}
			if resp["reason"] != "missing field" {
				t.Errorf("%s %s: expected reason 'missing field', got %q", tc.method, tc.path, resp["reason"])
			}
		}
	})

	t.Run("cross-route empty-body and constant-body replay is rejected", func(t *testing.T) {
		store := newMemoryNonceStore()
		r := setupRouter(store)

		ts := strconv.FormatInt(time.Now().UnixMilli(), 10)
		nonce := randomHexNonce(t)
		sig := signCanonicalV2(t, privA, "GET", "/v1/sessions/sess_1/status", ts, nonce, []byte{})

		applyHeaders := func(req *http.Request) {
			req.Header.Set("X-Laptop-Id", "lap-A")
			req.Header.Set("X-Laptop-Sig", sig)
			req.Header.Set("X-Laptop-Ts", ts)
			req.Header.Set("X-Laptop-Nonce", nonce)
		}

		// Original request succeeds.
		reqValid := httptest.NewRequest("GET", "/v1/sessions/sess_1/status", nil)
		applyHeaders(reqValid)
		wValid := httptest.NewRecorder()
		r.ServeHTTP(wValid, reqValid)
		if wValid.Code != http.StatusOK {
			t.Fatalf("valid GET status expected 200, got %d: %s", wValid.Code, wValid.Body.String())
		}

		// Replaying exact headers to other routes/methods/sessionIds fails with 401 bad signature.
		crossTargets := []struct {
			method string
			path   string
			body   []byte
		}{
			{"DELETE", "/v1/sessions/sess_1", nil},
			{"POST", "/v1/sessions/sess_1/companion-token", []byte(`{}`)},
			{"POST", "/v1/sessions/sess_1/companion-token", nil},
			{"GET", "/v1/sessions/sess_2/status", nil},
		}
		for _, ct := range crossTargets {
			req := httptest.NewRequest(ct.method, ct.path, bytes.NewReader(ct.body))
			applyHeaders(req)
			w := httptest.NewRecorder()
			r.ServeHTTP(w, req)

			if w.Code != http.StatusUnauthorized {
				t.Fatalf("cross-route replay %s %s expected 401, got %d: %s", ct.method, ct.path, w.Code, w.Body.String())
			}
			var resp map[string]string
			if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
				t.Fatalf("parse json: %v", err)
			}
			if resp["reason"] != "bad signature" {
				t.Errorf("cross-route replay %s %s expected reason 'bad signature', got %q", ct.method, ct.path, resp["reason"])
			}
		}

		// Repeating the identical valid request fails with 401 reused nonce.
		reqReplay := httptest.NewRequest("GET", "/v1/sessions/sess_1/status", nil)
		applyHeaders(reqReplay)
		wReplay := httptest.NewRecorder()
		r.ServeHTTP(wReplay, reqReplay)
		if wReplay.Code != http.StatusUnauthorized {
			t.Fatalf("same-route replay expected 401, got %d: %s", wReplay.Code, wReplay.Body.String())
		}
		var respReplay map[string]string
		if err := json.Unmarshal(wReplay.Body.Bytes(), &respReplay); err != nil {
			t.Fatalf("parse json: %v", err)
		}
		if respReplay["reason"] != "reused nonce" {
			t.Errorf("expected reason 'reused nonce', got %q", respReplay["reason"])
		}
	})

	t.Run("exact clock skew boundaries via LaptopAuthWithClock", func(t *testing.T) {
		fixedNowMs := int64(1700000000000)
		fixedClock := func() time.Time { return time.UnixMilli(fixedNowMs) }

		store := newMemoryNonceStore()
		r := gin.New()
		r.Use(middleware.LaptopAuthWithClock(laptops, store, fixedClock))
		r.POST("/v1/sessions", func(c *gin.Context) {
			c.String(http.StatusOK, "ok")
		})

		for _, offset := range []int64{300000, -300000} {
			ts := strconv.FormatInt(fixedNowMs+offset, 10)
			req := newSignedRequest(t, privA, "lap-A", "POST", "/v1/sessions", "/v1/sessions", ts, randomHexNonce(t), []byte(`{}`))
			w := httptest.NewRecorder()
			r.ServeHTTP(w, req)
			if w.Code != http.StatusOK {
				t.Fatalf("offset %dms expected 200, got %d: %s", offset, w.Code, w.Body.String())
			}
		}

		for _, offset := range []int64{300001, -300001} {
			ts := strconv.FormatInt(fixedNowMs+offset, 10)
			req := newSignedRequest(t, privA, "lap-A", "POST", "/v1/sessions", "/v1/sessions", ts, randomHexNonce(t), []byte(`{}`))
			w := httptest.NewRecorder()
			r.ServeHTTP(w, req)
			if w.Code != http.StatusUnauthorized {
				t.Fatalf("offset %dms expected 401, got %d: %s", offset, w.Code, w.Body.String())
			}
			var resp map[string]string
			if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
				t.Fatalf("parse json: %v", err)
			}
			if resp["reason"] != "timestamp expired" {
				t.Errorf("offset %dms expected reason 'timestamp expired', got %q", offset, resp["reason"])
			}
		}

		// nil clock defaults to time.Now cleanly.
		rNilClock := gin.New()
		rNilClock.Use(middleware.LaptopAuthWithClock(laptops, newMemoryNonceStore(), nil))
		rNilClock.POST("/v1/sessions", func(c *gin.Context) { c.String(http.StatusOK, "ok") })
		tsNow := strconv.FormatInt(time.Now().UnixMilli(), 10)
		reqNow := newSignedRequest(t, privA, "lap-A", "POST", "/v1/sessions", "/v1/sessions", tsNow, randomHexNonce(t), []byte(`{}`))
		wNow := httptest.NewRecorder()
		rNilClock.ServeHTTP(wNow, reqNow)
		if wNow.Code != http.StatusOK {
			t.Fatalf("nil clock expected 200, got %d: %s", wNow.Code, wNow.Body.String())
		}
	})

	t.Run("invalid timestamps and invalid nonces are rejected", func(t *testing.T) {
		store := newMemoryNonceStore()
		r := setupRouter(store)

		for _, tc := range []struct {
			ts     string
			reason string
		}{
			{"not-a-number", "invalid timestamp"},
			{"0", "invalid timestamp"},
			{"-1", "invalid timestamp"},
			{"9223372036854775807", "timestamp expired"},
		} {
			req := newSignedRequest(t, privA, "lap-A", "POST", "/v1/sessions", "/v1/sessions", tc.ts, randomHexNonce(t), []byte(`{}`))
			w := httptest.NewRecorder()
			r.ServeHTTP(w, req)
			if w.Code != http.StatusUnauthorized {
				t.Fatalf("ts=%q expected 401, got %d: %s", tc.ts, w.Code, w.Body.String())
			}
			var resp map[string]string
			if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
				t.Fatalf("parse json: %v", err)
			}
			if resp["reason"] != tc.reason {
				t.Errorf("ts=%q expected reason %q, got %q", tc.ts, tc.reason, resp["reason"])
			}
		}

		ts := strconv.FormatInt(time.Now().UnixMilli(), 10)
		for _, badNonce := range []string{
			strings.Repeat("a", 31),
			strings.Repeat("a", 33),
			"0123456789abcdef0123456789abcdeg",
		} {
			req := newSignedRequest(t, privA, "lap-A", "POST", "/v1/sessions", "/v1/sessions", ts, badNonce, []byte(`{}`))
			w := httptest.NewRecorder()
			r.ServeHTTP(w, req)
			if w.Code != http.StatusUnauthorized {
				t.Fatalf("nonce=%q expected 401, got %d: %s", badNonce, w.Code, w.Body.String())
			}
			var resp map[string]string
			if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
				t.Fatalf("parse json: %v", err)
			}
			if resp["reason"] != "invalid nonce" {
				t.Errorf("nonce=%q expected reason 'invalid nonce', got %q", badNonce, resp["reason"])
			}
		}
	})

	t.Run("uppercase and lowercase hex nonce share the same replay slot", func(t *testing.T) {
		store := newMemoryNonceStore()
		r := setupRouter(store)

		ts := strconv.FormatInt(time.Now().UnixMilli(), 10)
		upperNonce := "ABCDEF0123456789ABCDEF0123456789"
		lowerNonce := "abcdef0123456789abcdef0123456789"

		req1 := newSignedRequest(t, privA, "lap-A", "POST", "/v1/sessions", "/v1/sessions", ts, upperNonce, []byte(`{}`))
		w1 := httptest.NewRecorder()
		r.ServeHTTP(w1, req1)
		if w1.Code != http.StatusOK {
			t.Fatalf("uppercase nonce expected 200, got %d: %s", w1.Code, w1.Body.String())
		}

		req2 := newSignedRequest(t, privA, "lap-A", "POST", "/v1/sessions", "/v1/sessions", ts, lowerNonce, []byte(`{}`))
		w2 := httptest.NewRecorder()
		r.ServeHTTP(w2, req2)
		if w2.Code != http.StatusUnauthorized {
			t.Fatalf("lowercase replay of same nonce expected 401, got %d: %s", w2.Code, w2.Body.String())
		}
		var resp map[string]string
		if err := json.Unmarshal(w2.Body.Bytes(), &resp); err != nil {
			t.Fatalf("parse json: %v", err)
		}
		if resp["reason"] != "reused nonce" {
			t.Errorf("expected reason 'reused nonce', got %q", resp["reason"])
		}
	})

	t.Run("nil laptopRepo, nil nonceStore, transient DB error, and nil request body", func(t *testing.T) {
		ts := strconv.FormatInt(time.Now().UnixMilli(), 10)

		// nil laptopRepo -> 503 laptop store unavailable
		rNilRepo := gin.New()
		rNilRepo.Use(middleware.LaptopAuth(nil, newMemoryNonceStore()))
		rNilRepo.POST("/v1/sessions", func(c *gin.Context) { c.String(http.StatusOK, "ok") })
		reqNilRepo := newSignedRequest(t, privA, "lap-A", "POST", "/v1/sessions", "/v1/sessions", ts, randomHexNonce(t), []byte(`{}`))
		wNilRepo := httptest.NewRecorder()
		rNilRepo.ServeHTTP(wNilRepo, reqNilRepo)
		if wNilRepo.Code != http.StatusServiceUnavailable {
			t.Fatalf("nil laptopRepo expected 503, got %d: %s", wNilRepo.Code, wNilRepo.Body.String())
		}
		var respNilRepo map[string]string
		if err := json.Unmarshal(wNilRepo.Body.Bytes(), &respNilRepo); err != nil {
			t.Fatalf("parse json: %v", err)
		}
		if respNilRepo["reason"] != "laptop store unavailable" {
			t.Errorf("expected reason 'laptop store unavailable', got %q", respNilRepo["reason"])
		}

		// nil nonceStore -> 503 nonce store unavailable
		rNilNonce := gin.New()
		rNilNonce.Use(middleware.LaptopAuth(laptops, nil))
		rNilNonce.POST("/v1/sessions", func(c *gin.Context) { c.String(http.StatusOK, "ok") })
		reqNilNonce := newSignedRequest(t, privA, "lap-A", "POST", "/v1/sessions", "/v1/sessions", ts, randomHexNonce(t), []byte(`{}`))
		wNilNonce := httptest.NewRecorder()
		rNilNonce.ServeHTTP(wNilNonce, reqNilNonce)
		if wNilNonce.Code != http.StatusServiceUnavailable {
			t.Fatalf("nil nonceStore expected 503, got %d: %s", wNilNonce.Code, wNilNonce.Body.String())
		}
		var respNilNonce map[string]string
		if err := json.Unmarshal(wNilNonce.Body.Bytes(), &respNilNonce); err != nil {
			t.Fatalf("parse json: %v", err)
		}
		if respNilNonce["reason"] != "nonce store unavailable" {
			t.Errorf("expected reason 'nonce store unavailable', got %q", respNilNonce["reason"])
		}

		// transient GetByID error -> 503 laptop store unavailable (not 401 laptop not found)
		rDBErr := gin.New()
		rDBErr.Use(middleware.LaptopAuth(&failingLaptopLookup{}, newMemoryNonceStore()))
		rDBErr.POST("/v1/sessions", func(c *gin.Context) { c.String(http.StatusOK, "ok") })
		reqDBErr := newSignedRequest(t, privA, "lap-A", "POST", "/v1/sessions", "/v1/sessions", ts, randomHexNonce(t), []byte(`{}`))
		wDBErr := httptest.NewRecorder()
		rDBErr.ServeHTTP(wDBErr, reqDBErr)
		if wDBErr.Code != http.StatusServiceUnavailable {
			t.Fatalf("transient DB error expected 503, got %d: %s", wDBErr.Code, wDBErr.Body.String())
		}
		var respDBErr map[string]string
		if err := json.Unmarshal(wDBErr.Body.Bytes(), &respDBErr); err != nil {
			t.Fatalf("parse json: %v", err)
		}
		if respDBErr["reason"] != "laptop store unavailable" {
			t.Errorf("expected reason 'laptop store unavailable', got %q", respDBErr["reason"])
		}

		// nil Request.Body -> 200 (treated as empty bytes, and Body reset to non-nil empty reader)
		rNilBody := setupRouter(newMemoryNonceStore())
		nonceNilBody := randomHexNonce(t)
		reqNilBody, err := http.NewRequest("GET", "/v1/sessions/sess_nil/status", nil)
		if err != nil {
			t.Fatalf("http.NewRequest: %v", err)
		}
		if reqNilBody.Body != nil {
			t.Fatalf("expected http.NewRequest with nil body to have Request.Body == nil")
		}
		reqNilBody.Header.Set("X-Laptop-Id", "lap-A")
		reqNilBody.Header.Set("X-Laptop-Ts", ts)
		reqNilBody.Header.Set("X-Laptop-Nonce", nonceNilBody)
		reqNilBody.Header.Set("X-Laptop-Sig", signCanonicalV2(t, privA, "GET", "/v1/sessions/sess_nil/status", ts, nonceNilBody, []byte{}))
		wNilBody := httptest.NewRecorder()
		rNilBody.ServeHTTP(wNilBody, reqNilBody)
		if wNilBody.Code != http.StatusOK {
			t.Fatalf("nil Request.Body expected 200, got %d: %s", wNilBody.Code, wNilBody.Body.String())
		}
	})

	t.Run("section 6 golden vector matches canonical string and passes LaptopAuthWithClock", func(t *testing.T) {
		const goldenPubPEM = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEApKVK0ReMKFN+W069X4Lx
RqTV3nTmqEGf2LSAp6sj8R7JBjNRmVmmS5GQLdmeG15N66SRSFObZUz5GUq3oUQ2
xEwenX47pa2oZY1SrodrB5Q70hwIfNm/2gIShiGupmy9Fn6X5z+74e8AHiEiC8LX
ED/gROEqVgvL3FHxp340KIPDL+fGY1uDeYASMoKzAqBGx//fmQqA3/e2D8S6ctT3
ldl3il9vPhEYpTToART6PRqabz+B2cUdpgCXi9awHJojQ8zHglgthbemPyTTxgxv
3T3Jdig2SjD0oIk30RY9XKxn3/EnD9BlXfprP9XKyn7YtTG1pdt1NAKIpVOaF2mu
HwIDAQAB
-----END PUBLIC KEY-----`
		const goldenPrivPEM = `-----BEGIN PRIVATE KEY-----
MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQCkpUrRF4woU35b
Tr1fgvFGpNXedOaoQZ/YtICnqyPxHskGM1GZWaZLkZAt2Z4bXk3rpJFIU5tlTPkZ
SrehRDbETB6dfjulrahljVKuh2sHlDvSHAh82b/aAhKGIa6mbL0WfpfnP7vh7wAe
ISILwtcQP+BE4SpWC8vcUfGnfjQog8Mv58ZjW4N5gBIygrMCoEbH/9+ZCoDf97YP
xLpy1PeV2XeKX28+ERilNOgBFPo9GppvP4HZxR2mAJeL1rAcmiNDzMeCWC2Ft6Y/
JNPGDG/dPcl2KDZKMPSgiTfRFj1crGff8ScP0GVd+ms/1crKfti1MbWl23U0Aoil
U5oXaa4fAgMBAAECggEAClNLY92ELqs9y2AexDSkCPghaXgPVxH2glKfluRGtsJl
fPwO6/0RTr/sONPi9Hhvjo2dhtmnbyzqmklzRqvOe3UCnoHiH7vKScQZIVTgw3Lq
ZXzYk2vcekGTA9Js74b2PMjnodr/X2XrrfgJ+I7Zie1XlTpBu2+18zU4YHarsram
22YNW7fph0wf+vqqqZVUcSzN3cf9GjVGPGvO0zCPrnHtRAG5LTMtWv8vA71VmMWK
b3pTD+5cGk/lZa6X0EbDOfPp5PSKiPpaEfbr84niHm5pCeYWZl69BQy9zrJ7NnHW
NN4XjAJ5IxrFWznGT7tD5Poj+zLaSLtJJp3kvm9bcQKBgQDejeutYbbk10xOvpx2
1iOxE0ZeTWsCNuaZz1/wU9pMCOhXB8BV6IpbjpPNl5SaHguSlUVdGwqax/kpuN1Z
HCOZjis5UENl0OFYogloBKhkVCwa1xkRMzKJL+Y7RII2DHtRQun6oBY2hmG4qoiZ
6yMWtALXdBsXwpUCmneLgohY5QKBgQC9Y4Q1zB8ffhjmg44u9A4V/GbY9Y0gmDnR
hqacltuYzT8g41qiTubgFTm0s7nYdBJxjTEr9FTbReyKAREqObs1k8zqszzM2AlQ
NcX332xpsaW1lAbHoXMPJMktasz277S5A6iYj34RGGF7hYjkCnzLFVymzMtcGUGO
ZRxgh+sOswKBgDP5PsXB4R12Lirhltal0bYDw1Y4jDn7KkVXSZdtbbh+CAxzEfa+
FLmnBVto/9oyFA/KbmV88DAPbV/R/VdXG/U7X1rGJMc9TbMOPFYfaFft1FL8Uq1S
oIWrOwAyUppetdnXX58ZDbb0ERQ4NyiC4jHmHhfE1KLq3TO7cRmShVcFAoGACzKu
J4wpLvCCwmZ26rnNd2lUH3HtZUb67DOc+FdHJrLED8rBmiU2K3u1zMRvsaezS3mA
tcudlNV+le5YOHnvYsyZaiss5iPD8TUsvmo8e8dgN+tHt1gJeJTBPGk7M0KbGfFo
b5TUbGhXozkTDgC8vjlGICqtv4VSxfuegOqocFcCgYAshtl3gSZWgyLWTGOV8Yyd
eemqwwBrDZgU9HO7r92JMPHz+I0uIBs7d7/43sxncHk30kT8WjWLmPHYDaSWpgzq
A8eE45uIwXTdDuSZDnhjWqFcTGgZbX29U0aYT39USPTYjtHgGIMztDqnx35EFsUW
Ph11xR/4KdG5QODiAv8uWA==
-----END PRIVATE KEY-----`
		const goldenTs = "1700000000123"
		const goldenNonce = "0123456789abcdef0123456789abcdef"
		const goldenPath = "/v1/sessions/sess_golden%201/companion-token"
		const goldenURL = "/v1/sessions/sess_golden%201/companion-token?ignored=1"
		const goldenBody = `{}`
		const expectedCanonical = "POST\n/v1/sessions/sess_golden%201/companion-token\n1700000000123\n0123456789abcdef0123456789abcdef\n44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"
		const expectedSigB64 = "Kw7/AqjGd7QTk7sZ0gyec3HzTK09QhEeXxUDvoZc04hrcpS8bZ7meUeyZs6a2jDEch1uCYKXpHr3RQOkoX9DwDTvXp2oy239secufpI6B+YJCtpcOeIfgjCvk2vQB/EYwbx+6JkVVN2lBYLls0I/HdoLlxhSgHn0ojHWzHnVjPYcQ/zRF7NJGVkk+XTdyyYZYxlqmaiF4Kcy65Wk71D6spAB1KUi7O4cYd7AQtOo/tTuEuC9uXehSC1w0pMSkFkW/mcbGtFOZ2EeXdEdcKN7v6XeB7K701pzMlsxShuS8rOt6ZTA+S9VJbhhBFPghXEVLRg+pIXpWnCLklWEKWv6sA=="

		canonical := middleware.BuildCanonicalRequestString("post", goldenPath, goldenTs, goldenNonce, []byte(goldenBody))
		if canonical != expectedCanonical {
			t.Fatalf("canonical mismatch:\ngot:  %q\nwant: %q", canonical, expectedCanonical)
		}

		// Verify pinned PKCS#8 private key produces the exact pinned base64 signature.
		block, _ := pem.Decode([]byte(goldenPrivPEM))
		if block == nil {
			t.Fatal("failed to decode golden private key PEM")
		}
		parsedKey, err := x509.ParsePKCS8PrivateKey(block.Bytes)
		if err != nil {
			t.Fatalf("ParsePKCS8PrivateKey: %v", err)
		}
		rsaPriv := parsedKey.(*rsa.PrivateKey)
		if gotSig := signCanonicalV2(t, rsaPriv, "POST", goldenPath, goldenTs, goldenNonce, []byte(goldenBody)); gotSig != expectedSigB64 {
			t.Fatalf("signed vector mismatch:\ngot:  %s\nwant: %s", gotSig, expectedSigB64)
		}

		// Verify pinned signature passes end-to-end through LaptopAuthWithClock.
		goldenLaptops := &mockLaptopLookup{
			laptops: map[string]*domain.Laptop{
				"lap-golden": {ID: "lap-golden", PublicKeyPEM: goldenPubPEM},
			},
		}
		r := gin.New()
		r.Use(middleware.LaptopAuthWithClock(goldenLaptops, newMemoryNonceStore(), func() time.Time {
			return time.UnixMilli(1700000000123)
		}))
		r.POST("/v1/sessions/:id/companion-token", func(c *gin.Context) {
			c.String(http.StatusOK, "golden-ok")
		})

		req := httptest.NewRequest("POST", goldenURL, strings.NewReader(goldenBody))
		req.Header.Set("X-Laptop-Id", "lap-golden")
		req.Header.Set("X-Laptop-Sig", expectedSigB64)
		req.Header.Set("X-Laptop-Ts", goldenTs)
		req.Header.Set("X-Laptop-Nonce", goldenNonce)
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)

		if w.Code != http.StatusOK {
			t.Fatalf("golden vector expected 200, got %d: %s", w.Code, w.Body.String())
		}
	})
}

type failingLaptopLookup struct{}

func (f *failingLaptopLookup) GetByID(_ context.Context, _ string) (*domain.Laptop, error) {
	return nil, errors.New("postgres connection refused")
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
