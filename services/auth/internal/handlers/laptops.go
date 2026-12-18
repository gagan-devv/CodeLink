package handlers

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"log"
	"net"
	"net/http"
	"sync"
	"time"

	"github.com/gagan-devv/codelink/services/auth/internal/crypto"
	"github.com/gagan-devv/codelink/services/auth/internal/domain"
	"github.com/gagan-devv/codelink/services/auth/internal/middleware"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

const (
	maxDistinctKeysPerIP  = 50
	registrationCapWindow = time.Hour
	maxTrackedRegIPs      = 10000
)

type LaptopStore interface {
	GetByPublicKey(ctx context.Context, pubKeyPEM string) (*domain.Laptop, error)
	Create(ctx context.Context, laptop *domain.Laptop) error
}

type ipRegistrationTracker struct {
	mu      sync.Mutex
	entries map[string]map[string]time.Time
	window  time.Duration
	maxKeys int
	maxIPs  int
	now     func() time.Time
}

func newIPRegistrationTracker(maxKeys int, window time.Duration, maxIPs int) *ipRegistrationTracker {
	return &ipRegistrationTracker{
		entries: make(map[string]map[string]time.Time),
		window:  window,
		maxKeys: maxKeys,
		maxIPs:  maxIPs,
		now:     time.Now,
	}
}

func (t *ipRegistrationTracker) pruneIPLocked(ip string, now time.Time) map[string]time.Time {
	keys := t.entries[ip]
	if keys == nil {
		return nil
	}
	cutoff := now.Add(-t.window)
	for k, ts := range keys {
		if !ts.After(cutoff) {
			delete(keys, k)
		}
	}
	if len(keys) == 0 {
		delete(t.entries, ip)
		return nil
	}
	return keys
}

func (t *ipRegistrationTracker) canRegister(ip, keyHash string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()

	now := t.now()
	keys := t.pruneIPLocked(ip, now)
	if keys == nil {
		return true
	}
	if _, exists := keys[keyHash]; exists {
		return true
	}
	return len(keys) < t.maxKeys
}

func (t *ipRegistrationTracker) record(ip, keyHash string) {
	t.mu.Lock()
	defer t.mu.Unlock()

	now := t.now()
	keys := t.pruneIPLocked(ip, now)
	if keys == nil {
		if len(t.entries) >= t.maxIPs {
			for existingIP := range t.entries {
				t.pruneIPLocked(existingIP, now)
			}
			if len(t.entries) >= t.maxIPs {
				for existingIP := range t.entries {
					delete(t.entries, existingIP)
					break
				}
			}
		}
		keys = make(map[string]time.Time)
		t.entries[ip] = keys
	}
	keys[keyHash] = now
}

type LaptopHandler struct {
	laptopRepo     LaptopStore
	trustedProxies []*net.IPNet
	regTracker     *ipRegistrationTracker
}

func NewLaptopHandler(repo LaptopStore) *LaptopHandler {
	return &LaptopHandler{
		laptopRepo:     repo,
		trustedProxies: middleware.ParseTrustedProxies(middleware.DefaultTrustedProxyCIDRs),
		regTracker:     newIPRegistrationTracker(maxDistinctKeysPerIP, registrationCapWindow, maxTrackedRegIPs),
	}
}

// SetTrustedProxies configures the trusted proxy CIDRs used when extracting
// client IPs for the per-IP registration cap.
func (h *LaptopHandler) SetTrustedProxies(trusted []*net.IPNet) {
	h.trustedProxies = trusted
}

type registerRequest struct {
	PublicKeyPEM string `json:"publicKeyPem" binding:"required"`
}

func hashPublicKey(pemStr string) string {
	sum := sha256.Sum256([]byte(pemStr))
	return hex.EncodeToString(sum[:])
}

func (h *LaptopHandler) Register(c *gin.Context) {
	var req registerRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	if _, err := crypto.ParseRSAPublicKey(req.PublicKeyPEM); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid RSA public key PEM"})
		return
	}

	existing, err := h.laptopRepo.GetByPublicKey(c.Request.Context(), req.PublicKeyPEM)
	if err == nil {
		c.JSON(http.StatusOK, gin.H{"laptopId": existing.ID})
		return
	}

	clientIP := middleware.ClientIP(c.Request, h.trustedProxies)
	keyHash := hashPublicKey(req.PublicKeyPEM)
	if h.regTracker != nil && !h.regTracker.canRegister(clientIP, keyHash) {
		reason := "too many registrations from this IP"
		log.Printf("laptop register failed: status=429 ip=%s reason=%s\n", clientIP, reason)
		c.JSON(http.StatusTooManyRequests, gin.H{
			"error":  "registration cap exceeded",
			"reason": reason,
		})
		return
	}

	laptop := &domain.Laptop{
		ID:           "lap_" + uuid.New().String(),
		PublicKeyPEM: req.PublicKeyPEM,
		RegisteredAt: time.Now().UTC(),
		LastSeenAt:   time.Now().UTC(),
	}
	if err := h.laptopRepo.Create(c.Request.Context(), laptop); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to register"})
		return
	}

	if h.regTracker != nil {
		h.regTracker.record(clientIP, keyHash)
	}

	c.JSON(http.StatusCreated, gin.H{"laptopId": laptop.ID})
}
