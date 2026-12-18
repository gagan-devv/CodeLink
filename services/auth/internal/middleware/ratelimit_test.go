package middleware_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gagan-devv/codelink/services/auth/internal/middleware"
	"github.com/gin-gonic/gin"
)

func TestRateLimiter_AllowAndRefill(t *testing.T) {
	now := time.Unix(1700000000, 0)
	rl := middleware.NewRateLimiter(5, time.Minute, 100, nil)
	rl.SetClock(func() time.Time { return now })

	for i := 0; i < 5; i++ {
		if !rl.Allow("1.2.3.4") {
			t.Fatalf("request %d should be allowed", i+1)
		}
	}
	if rl.Allow("1.2.3.4") {
		t.Fatal("6th request should be refused")
	}

	// Different key has its own bucket.
	if !rl.Allow("5.6.7.8") {
		t.Fatal("different key should be allowed")
	}

	// Advance time by full window -> bucket refills.
	now = now.Add(time.Minute)
	for i := 0; i < 5; i++ {
		if !rl.Allow("1.2.3.4") {
			t.Fatalf("request %d after window refill should be allowed", i+1)
		}
	}
	if rl.Allow("1.2.3.4") {
		t.Fatal("6th request after refill should be refused")
	}
}

func TestRateLimiter_EvictionAndCap(t *testing.T) {
	now := time.Unix(1700000000, 0)
	const maxKeys = 10
	rl := middleware.NewRateLimiter(5, time.Minute, maxKeys, nil)
	rl.SetClock(func() time.Time { return now })

	// Insert 25 distinct keys within the window; store must stay <= maxKeys.
	for i := 0; i < 25; i++ {
		rl.Allow(fmt.Sprintf("key-%d", i))
		if rl.Len() > maxKeys {
			t.Fatalf("key store exceeded cap %d: got %d", maxKeys, rl.Len())
		}
	}
	if rl.Len() != maxKeys {
		t.Fatalf("expected store len %d, got %d", maxKeys, rl.Len())
	}

	// Advance past window so all existing keys become untouched > window,
	// then touch one new key to trigger sweep.
	now = now.Add(time.Minute + time.Second)
	rl.Allow("fresh-key")
	if rl.Len() != 1 {
		t.Fatalf("expected expired keys to be evicted leaving 1 key, got %d", rl.Len())
	}
}

func TestClientIP_TrustedProxies(t *testing.T) {
	trusted := middleware.ParseTrustedProxies(middleware.DefaultTrustedProxyCIDRs)

	t.Run("uses X-Forwarded-For when RemoteAddr is a trusted proxy", func(t *testing.T) {
		req := httptest.NewRequest("POST", "/v1/laptops/register", nil)
		req.RemoteAddr = "10.0.0.5:43210"
		req.Header.Set("X-Forwarded-For", "203.0.113.42, 100.64.0.1")

		got := middleware.ClientIP(req, trusted)
		if got != "203.0.113.42" {
			t.Fatalf("expected 203.0.113.42, got %q", got)
		}
	})

	t.Run("ignores X-Forwarded-For when RemoteAddr is untrusted", func(t *testing.T) {
		req := httptest.NewRequest("POST", "/v1/laptops/register", nil)
		req.RemoteAddr = "198.51.100.9:5555"
		req.Header.Set("X-Forwarded-For", "203.0.113.42")

		got := middleware.ClientIP(req, trusted)
		if got != "198.51.100.9" {
			t.Fatalf("expected 198.51.100.9, got %q", got)
		}
	})
}

func TestRateLimiter_MiddlewareJSONErrorShape(t *testing.T) {
	gin.SetMode(gin.TestMode)
	trusted := middleware.ParseTrustedProxies(middleware.DefaultTrustedProxyCIDRs)
	rl := middleware.NewRateLimiter(1, time.Minute, 100, trusted)

	r := gin.New()
	r.POST("/test", rl.Middleware(), func(c *gin.Context) {
		c.Status(http.StatusOK)
	})

	req1 := httptest.NewRequest("POST", "/test", nil)
	req1.RemoteAddr = "127.0.0.1:1234"
	req1.Header.Set("X-Forwarded-For", "203.0.113.10")
	w1 := httptest.NewRecorder()
	r.ServeHTTP(w1, req1)
	if w1.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", w1.Code)
	}

	req2 := httptest.NewRequest("POST", "/test", nil)
	req2.RemoteAddr = "127.0.0.1:1235"
	req2.Header.Set("X-Forwarded-For", "203.0.113.10")
	w2 := httptest.NewRecorder()
	r.ServeHTTP(w2, req2)
	if w2.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429, got %d", w2.Code)
	}

	var body map[string]string
	if err := json.Unmarshal(w2.Body.Bytes(), &body); err != nil {
		t.Fatalf("unmarshal 429 response: %v", err)
	}
	if body["error"] == "" || body["reason"] == "" {
		t.Fatalf("expected error and reason fields in 429 JSON, got %v", body)
	}
}
