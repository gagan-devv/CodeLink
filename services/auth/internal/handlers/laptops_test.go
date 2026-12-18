package handlers_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/gagan-devv/codelink/services/auth/internal/domain"
	"github.com/gagan-devv/codelink/services/auth/internal/handlers"
	"github.com/gagan-devv/codelink/services/auth/internal/middleware"
	"github.com/gagan-devv/codelink/services/auth/internal/repository"
	"github.com/gin-gonic/gin"
)

type mockLaptopStore struct {
	mu      sync.Mutex
	byPub   map[string]*domain.Laptop
}

func newMockLaptopStore() *mockLaptopStore {
	return &mockLaptopStore{byPub: make(map[string]*domain.Laptop)}
}

func (m *mockLaptopStore) GetByPublicKey(ctx context.Context, pubKeyPEM string) (*domain.Laptop, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if l, ok := m.byPub[pubKeyPEM]; ok {
		return l, nil
	}
	return nil, repository.ErrLaptopNotFound
}

func (m *mockLaptopStore) Create(ctx context.Context, laptop *domain.Laptop) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.byPub[laptop.PublicKeyPEM] = laptop
	return nil
}

func TestLaptopRegister_RateLimit10PerMinutePerIP(t *testing.T) {
	gin.SetMode(gin.TestMode)

	store := newMockLaptopStore()
	handler := handlers.NewLaptopHandler(store)
	trusted := middleware.ParseTrustedProxies(middleware.DefaultTrustedProxyCIDRs)
	limiter := middleware.NewRateLimiter(10, time.Minute, 1000, trusted)

	r := gin.New()
	r.POST("/v1/laptops/register", limiter.Middleware(), handler.Register)

	_, pubPEM, _ := generateRSAKeys(t)
	payload, _ := json.Marshal(map[string]string{"publicKeyPem": pubPEM})

	for i := 1; i <= 10; i++ {
		req := httptest.NewRequest("POST", "/v1/laptops/register", bytes.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		req.RemoteAddr = "127.0.0.1:1234"
		req.Header.Set("X-Forwarded-For", "198.51.100.77")
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)

		if i == 1 && w.Code != http.StatusCreated {
			t.Fatalf("request 1 expected 201, got %d: %s", w.Code, w.Body.String())
		}
		if i > 1 && w.Code != http.StatusOK {
			t.Fatalf("request %d expected 200, got %d: %s", i, w.Code, w.Body.String())
		}
	}

	req11 := httptest.NewRequest("POST", "/v1/laptops/register", bytes.NewReader(payload))
	req11.Header.Set("Content-Type", "application/json")
	req11.RemoteAddr = "127.0.0.1:1234"
	req11.Header.Set("X-Forwarded-For", "198.51.100.77")
	w11 := httptest.NewRecorder()
	r.ServeHTTP(w11, req11)
	if w11.Code != http.StatusTooManyRequests {
		t.Fatalf("11th request expected 429, got %d: %s", w11.Code, w11.Body.String())
	}
}

func TestLaptopRegister_DistinctKeyCapAllowsExistingKey(t *testing.T) {
	gin.SetMode(gin.TestMode)

	store := newMockLaptopStore()
	handler := handlers.NewLaptopHandler(store)

	r := gin.New()
	r.POST("/v1/laptops/register", handler.Register)

	// Register 50 distinct public keys from the same IP.
	var firstPubPEM string
	var firstLaptopID string
	for i := 0; i < 50; i++ {
		_, pubPEM, _ := generateRSAKeys(t)
		if i == 0 {
			firstPubPEM = pubPEM
		}
		payload, _ := json.Marshal(map[string]string{"publicKeyPem": pubPEM})
		req := httptest.NewRequest("POST", "/v1/laptops/register", bytes.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		req.RemoteAddr = "127.0.0.1:1234"
		req.Header.Set("X-Forwarded-For", "203.0.113.99")
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)

		if w.Code != http.StatusCreated {
			t.Fatalf("key %d expected 201, got %d: %s", i+1, w.Code, w.Body.String())
		}
		if i == 0 {
			var resp map[string]string
			if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
				t.Fatalf("unmarshal: %v", err)
			}
			firstLaptopID = resp["laptopId"]
		}
	}

	// 51st distinct public key from the same IP must be refused with 429 and distinct reason.
	_, pubPEM51, _ := generateRSAKeys(t)
	payload51, _ := json.Marshal(map[string]string{"publicKeyPem": pubPEM51})
	req51 := httptest.NewRequest("POST", "/v1/laptops/register", bytes.NewReader(payload51))
	req51.Header.Set("Content-Type", "application/json")
	req51.RemoteAddr = "127.0.0.1:1234"
	req51.Header.Set("X-Forwarded-For", "203.0.113.99")
	w51 := httptest.NewRecorder()
	r.ServeHTTP(w51, req51)

	if w51.Code != http.StatusTooManyRequests {
		t.Fatalf("51st distinct key expected 429, got %d: %s", w51.Code, w51.Body.String())
	}
	var errResp map[string]string
	if err := json.Unmarshal(w51.Body.Bytes(), &errResp); err != nil {
		t.Fatalf("unmarshal 429: %v", err)
	}
	if errResp["reason"] != "too many registrations from this IP" {
		t.Fatalf("expected distinct registration cap reason, got %q", errResp["reason"])
	}

	// Existing public key must STILL be allowed to re-register while the IP cap is saturated.
	existingPayload, _ := json.Marshal(map[string]string{"publicKeyPem": firstPubPEM})
	reqExisting := httptest.NewRequest("POST", "/v1/laptops/register", bytes.NewReader(existingPayload))
	reqExisting.Header.Set("Content-Type", "application/json")
	reqExisting.RemoteAddr = "127.0.0.1:1234"
	reqExisting.Header.Set("X-Forwarded-For", "203.0.113.99")
	wExisting := httptest.NewRecorder()
	r.ServeHTTP(wExisting, reqExisting)

	if wExisting.Code != http.StatusOK {
		t.Fatalf("existing key expected 200 while IP cap saturated, got %d: %s", wExisting.Code, wExisting.Body.String())
	}
	var okResp map[string]string
	if err := json.Unmarshal(wExisting.Body.Bytes(), &okResp); err != nil {
		t.Fatalf("unmarshal 200: %v", err)
	}
	if okResp["laptopId"] != firstLaptopID {
		t.Fatalf("expected laptopId %q, got %q", firstLaptopID, okResp["laptopId"])
	}

	// Different IP is unaffected.
	reqOtherIP := httptest.NewRequest("POST", "/v1/laptops/register", bytes.NewReader(payload51))
	reqOtherIP.Header.Set("Content-Type", "application/json")
	reqOtherIP.RemoteAddr = fmt.Sprintf("127.0.0.1:%d", 1235)
	reqOtherIP.Header.Set("X-Forwarded-For", "203.0.113.100")
	wOtherIP := httptest.NewRecorder()
	r.ServeHTTP(wOtherIP, reqOtherIP)
	if wOtherIP.Code != http.StatusCreated {
		t.Fatalf("different IP expected 201, got %d: %s", wOtherIP.Code, wOtherIP.Body.String())
	}
}
