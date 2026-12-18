package handlers_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/gagan-devv/codelink/services/auth/internal/config"
	"github.com/gagan-devv/codelink/services/auth/internal/domain"
	"github.com/gagan-devv/codelink/services/auth/internal/handlers"
	"github.com/gagan-devv/codelink/services/auth/internal/repository"
	"github.com/gin-gonic/gin"
)

func TestSessionHandler_Create_ValidationAndErrors(t *testing.T) {
	gin.SetMode(gin.TestMode)

	handler := handlers.NewSessionHandler(nil, nil, &config.Config{
		HMACSecret: "test-secret",
		RelayWSS:   "ws://localhost:8082/ws",
	})

	r := gin.New()
	r.POST("/v1/sessions", func(c *gin.Context) {
		// Mock authenticated laptopID from LaptopAuth middleware
		c.Set("laptopID", "lap-auth-123")
		handler.Create(c)
	})

	var logBuf bytes.Buffer
	log.SetOutput(&logBuf)
	defer log.SetOutput(os.Stderr)

	t.Run("missing fields returns 400 with missing field reason", func(t *testing.T) {
		logBuf.Reset()
		req := httptest.NewRequest("POST", "/v1/sessions", strings.NewReader(`{}`))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)

		if w.Code != http.StatusBadRequest {
			t.Fatalf("expected 400, got %d", w.Code)
		}

		var resp map[string]string
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatalf("failed to parse json response: %v", err)
		}
		if resp["reason"] != "missing field" {
			t.Errorf("expected reason 'missing field', got %q", resp["reason"])
		}

		logOutput := logBuf.String()
		if !strings.Contains(logOutput, "status=400") || !strings.Contains(logOutput, "reason=missing field") {
			t.Errorf("expected log to contain status=400 and reason=missing field: %s", logOutput)
		}
		if !strings.Contains(logOutput, "laptopId=lap-auth-123") {
			t.Errorf("expected log to contain laptopId=lap-auth-123: %s", logOutput)
		}
	})

	t.Run("laptopId mismatch returns 403 with laptopId mismatch reason", func(t *testing.T) {
		logBuf.Reset()
		body, _ := json.Marshal(map[string]interface{}{
			"laptopId":    "lap-other-456",
			"requestedAt": time.Now().UnixMilli(),
		})
		req := httptest.NewRequest("POST", "/v1/sessions", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)

		if w.Code != http.StatusForbidden {
			t.Fatalf("expected 403, got %d", w.Code)
		}

		var resp map[string]string
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatalf("failed to parse json response: %v", err)
		}
		if resp["reason"] != "laptopId mismatch" {
			t.Errorf("expected reason 'laptopId mismatch', got %q", resp["reason"])
		}

		logOutput := logBuf.String()
		if !strings.Contains(logOutput, "status=403") || !strings.Contains(logOutput, "reason=laptopId mismatch") {
			t.Errorf("expected log to contain status=403 and reason=laptopId mismatch: %s", logOutput)
		}
	})

	t.Run("expired timestamp returns 401 with expired timestamp reason", func(t *testing.T) {
		logBuf.Reset()
		body, _ := json.Marshal(map[string]interface{}{
			"laptopId":    "lap-auth-123",
			"requestedAt": time.Now().Add(-10 * time.Minute).UnixMilli(),
		})
		req := httptest.NewRequest("POST", "/v1/sessions", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)

		if w.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401, got %d", w.Code)
		}

		var resp map[string]string
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatalf("failed to parse json response: %v", err)
		}
		if resp["reason"] != "expired timestamp" {
			t.Errorf("expected reason 'expired timestamp', got %q", resp["reason"])
		}

		logOutput := logBuf.String()
		if !strings.Contains(logOutput, "status=401") || !strings.Contains(logOutput, "reason=expired timestamp") {
			t.Errorf("expected log to contain status=401 and reason=expired timestamp: %s", logOutput)
		}
		if !strings.Contains(logOutput, "laptopId=lap-auth-123") {
			t.Errorf("expected log to contain laptopId=lap-auth-123: %s", logOutput)
		}
	})
}

type trackingSessionStore struct {
	sessions   map[string]*repository.RedisSession
	revokedIDs []string
}

func (s *trackingSessionStore) GetRedisSession(_ context.Context, sessionID string) (*repository.RedisSession, error) {
	if sess, ok := s.sessions[sessionID]; ok {
		return sess, nil
	}
	return nil, errors.New("session not found")
}

func (s *trackingSessionStore) Create(_ context.Context, _ *domain.Session, _ string) error {
	return nil
}

func (s *trackingSessionStore) Activate(_ context.Context, _, _, _, _, _ string) error {
	return nil
}

func (s *trackingSessionStore) Revoke(_ context.Context, sessionID string) error {
	s.revokedIDs = append(s.revokedIDs, sessionID)
	delete(s.sessions, sessionID)
	return nil
}

func TestSessionHandler_Status(t *testing.T) {
	gin.SetMode(gin.TestMode)

	store := &trackingSessionStore{
		sessions: map[string]*repository.RedisSession{
			"sess-active": {
				State:          string(domain.SessionActive),
				LaptopID:       "lap-owner-1",
				MobileDeviceID: "mob-device-1",
				LaptopToken:    "host-jwt-token",
				MobileToken:    "client-jwt-token",
			},
			"sess-pending": {
				State:    string(domain.SessionPending),
				LaptopID: "lap-owner-1",
			},
		},
	}

	handler := handlers.NewSessionHandler(store, nil, &config.Config{
		HMACSecret: "test-secret",
		RelayWSS:   "ws://localhost:8082/ws",
	})

	newRouter := func(callerLaptopID string) *gin.Engine {
		r := gin.New()
		r.GET("/v1/sessions/:id/status", func(c *gin.Context) {
			c.Set("laptopID", callerLaptopID)
			handler.Status(c)
		})
		return r
	}

	t.Run("owner gets 200 with mobileDeviceId and laptopToken when active", func(t *testing.T) {
		r := newRouter("lap-owner-1")
		req := httptest.NewRequest("GET", "/v1/sessions/sess-active/status", nil)
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)

		if w.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
		}

		var resp struct {
			State          string  `json:"state"`
			MobileDeviceID *string `json:"mobileDeviceId"`
			LaptopToken    *string `json:"laptopToken"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatalf("parse json: %v", err)
		}
		if resp.State != "active" {
			t.Errorf("expected state 'active', got %q", resp.State)
		}
		if resp.MobileDeviceID == nil || *resp.MobileDeviceID != "mob-device-1" {
			t.Errorf("expected mobileDeviceId 'mob-device-1', got %v", resp.MobileDeviceID)
		}
		if resp.LaptopToken == nil || *resp.LaptopToken != "host-jwt-token" {
			t.Errorf("expected laptopToken 'host-jwt-token', got %v", resp.LaptopToken)
		}
	})

	t.Run("owner gets 200 with nil token fields when pending", func(t *testing.T) {
		r := newRouter("lap-owner-1")
		req := httptest.NewRequest("GET", "/v1/sessions/sess-pending/status", nil)
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)

		if w.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
		}

		var resp struct {
			State          string  `json:"state"`
			MobileDeviceID *string `json:"mobileDeviceId"`
			LaptopToken    *string `json:"laptopToken"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatalf("parse json: %v", err)
		}
		if resp.State != "pending" {
			t.Errorf("expected state 'pending', got %q", resp.State)
		}
		if resp.MobileDeviceID != nil {
			t.Errorf("expected nil mobileDeviceId, got %v", *resp.MobileDeviceID)
		}
		if resp.LaptopToken != nil {
			t.Errorf("expected nil laptopToken, got %v", *resp.LaptopToken)
		}
	})

	t.Run("laptopId mismatch returns 403", func(t *testing.T) {
		r := newRouter("lap-other-999")
		req := httptest.NewRequest("GET", "/v1/sessions/sess-active/status", nil)
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)

		if w.Code != http.StatusForbidden {
			t.Fatalf("expected 403, got %d: %s", w.Code, w.Body.String())
		}
	})

	t.Run("missing session returns 404", func(t *testing.T) {
		r := newRouter("lap-owner-1")
		req := httptest.NewRequest("GET", "/v1/sessions/sess-missing/status", nil)
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)

		if w.Code != http.StatusNotFound {
			t.Fatalf("expected 404, got %d: %s", w.Code, w.Body.String())
		}
	})
}

func TestSessionHandler_Revoke(t *testing.T) {
	gin.SetMode(gin.TestMode)

	newFixture := func() (*trackingSessionStore, *handlers.SessionHandler) {
		store := &trackingSessionStore{
			sessions: map[string]*repository.RedisSession{
				"sess-1": {
					State:          string(domain.SessionActive),
					LaptopID:       "lap-owner-1",
					MobileDeviceID: "mob-device-1",
					LaptopToken:    "host-jwt-token",
					MobileToken:    "client-jwt-token",
				},
			},
		}
		handler := handlers.NewSessionHandler(store, nil, &config.Config{
			HMACSecret: "test-secret",
			RelayWSS:   "ws://localhost:8082/ws",
		})
		return store, handler
	}

	t.Run("owner gets 204 and session is deleted from store", func(t *testing.T) {
		store, handler := newFixture()
		r := gin.New()
		r.DELETE("/v1/sessions/:id", func(c *gin.Context) {
			c.Set("laptopID", "lap-owner-1")
			handler.Revoke(c)
		})

		req := httptest.NewRequest("DELETE", "/v1/sessions/sess-1", nil)
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)

		if w.Code != http.StatusNoContent {
			t.Fatalf("expected 204, got %d: %s", w.Code, w.Body.String())
		}
		if len(store.revokedIDs) != 1 || store.revokedIDs[0] != "sess-1" {
			t.Errorf("expected Revoke('sess-1'), got %v", store.revokedIDs)
		}
		if _, exists := store.sessions["sess-1"]; exists {
			t.Errorf("expected sess-1 to be deleted from store")
		}
	})

	t.Run("laptopId mismatch returns 403 without deleting session", func(t *testing.T) {
		store, handler := newFixture()
		r := gin.New()
		r.DELETE("/v1/sessions/:id", func(c *gin.Context) {
			c.Set("laptopID", "lap-other-999")
			handler.Revoke(c)
		})

		req := httptest.NewRequest("DELETE", "/v1/sessions/sess-1", nil)
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)

		if w.Code != http.StatusForbidden {
			t.Fatalf("expected 403, got %d: %s", w.Code, w.Body.String())
		}
		if len(store.revokedIDs) != 0 {
			t.Errorf("expected no Revoke calls on 403, got %v", store.revokedIDs)
		}
		if _, exists := store.sessions["sess-1"]; !exists {
			t.Errorf("expected sess-1 to remain in store after 403")
		}
	})

	t.Run("missing session returns 404", func(t *testing.T) {
		_, handler := newFixture()
		r := gin.New()
		r.DELETE("/v1/sessions/:id", func(c *gin.Context) {
			c.Set("laptopID", "lap-owner-1")
			handler.Revoke(c)
		})

		req := httptest.NewRequest("DELETE", "/v1/sessions/sess-missing", nil)
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)

		if w.Code != http.StatusNotFound {
			t.Fatalf("expected 404, got %d: %s", w.Code, w.Body.String())
		}
	})
}
