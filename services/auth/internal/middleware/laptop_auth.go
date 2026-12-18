package middleware

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gagan-devv/codelink/services/auth/internal/crypto"
	"github.com/gagan-devv/codelink/services/auth/internal/domain"
	"github.com/gagan-devv/codelink/services/auth/internal/repository"
	"github.com/gin-gonic/gin"
	"github.com/redis/go-redis/v9"
)

const (
	maxTimestampSkewMs = 300 * 1000
	nonceTTL           = 600 * time.Second
	nonceHexLen        = 32
)

// LaptopLookup retrieves a registered laptop by ID.
type LaptopLookup interface {
	GetByID(ctx context.Context, id string) (*domain.Laptop, error)
}

// NonceStore atomically claims a request nonce for replay protection.
type NonceStore interface {
	ClaimNonce(ctx context.Context, key string, ttl time.Duration) (bool, error)
}

// RedisNonceStore implements NonceStore using Redis SETNX with a TTL.
type RedisNonceStore struct {
	client *redis.Client
}

// NewRedisNonceStore constructs a Redis-backed NonceStore.
func NewRedisNonceStore(client *redis.Client) *RedisNonceStore {
	return &RedisNonceStore{client: client}
}

// ClaimNonce stores the nonce key in Redis with SETNX and the given TTL.
// Returns true if the nonce was unused and is now claimed, false if already used.
func (s *RedisNonceStore) ClaimNonce(ctx context.Context, key string, ttl time.Duration) (bool, error) {
	return s.client.SetNX(ctx, key, "1", ttl).Result()
}

// BuildCanonicalRequestString constructs the v2 canonical string to sign:
// METHOD + "\n" + PATH + "\n" + TIMESTAMP_MS + "\n" + NONCE + "\n" + SHA256_HEX(body)
func BuildCanonicalRequestString(method, path, timestampMs, nonce string, body []byte) string {
	sum := sha256.Sum256(body)
	bodyHashHex := hex.EncodeToString(sum[:])
	return fmt.Sprintf("%s\n%s\n%s\n%s\n%s", strings.ToUpper(method), path, timestampMs, nonce, bodyHashHex)
}

func isValidHexNonce(nonce string) bool {
	if len(nonce) != nonceHexLen {
		return false
	}
	for i := 0; i < len(nonce); i++ {
		c := nonce[i]
		isDigit := c >= '0' && c <= '9'
		isLower := c >= 'a' && c <= 'f'
		isUpper := c >= 'A' && c <= 'F'
		if !isDigit && !isLower && !isUpper {
			return false
		}
	}
	return true
}

// LaptopAuth authenticates signed laptop requests using the system clock.
func LaptopAuth(laptopRepo LaptopLookup, nonceStore NonceStore) gin.HandlerFunc {
	return LaptopAuthWithClock(laptopRepo, nonceStore, time.Now)
}

// LaptopAuthWithClock authenticates signed laptop requests using the provided clock function.
// If now is nil, it defaults to time.Now.
func LaptopAuthWithClock(laptopRepo LaptopLookup, nonceStore NonceStore, now func() time.Time) gin.HandlerFunc {
	if now == nil {
		now = time.Now
	}

	return func(c *gin.Context) {
		laptopID := c.GetHeader("X-Laptop-Id")
		sigB64 := c.GetHeader("X-Laptop-Sig")
		tsStr := c.GetHeader("X-Laptop-Ts")
		nonce := c.GetHeader("X-Laptop-Nonce")

		if laptopID == "" || sigB64 == "" || tsStr == "" || nonce == "" {
			lid := laptopID
			if lid == "" {
				lid = "(none)"
			}
			reason := "missing field"
			log.Printf("session auth failed: status=401 laptopId=%s reason=%s\n", lid, reason)
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{
				"error":  "missing X-Laptop-Id, X-Laptop-Sig, X-Laptop-Ts, or X-Laptop-Nonce header",
				"reason": reason,
			})
			return
		}

		tsMs, err := strconv.ParseInt(tsStr, 10, 64)
		if err != nil || tsMs <= 0 {
			reason := "invalid timestamp"
			log.Printf("session auth failed: status=401 laptopId=%s reason=%s\n", laptopID, reason)
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{
				"error":  "invalid X-Laptop-Ts header",
				"reason": reason,
			})
			return
		}

		nowMs := now().UnixMilli()
		var diffMs int64
		if nowMs >= tsMs {
			diffMs = nowMs - tsMs
		} else {
			diffMs = tsMs - nowMs
		}
		if diffMs > maxTimestampSkewMs {
			reason := "timestamp expired"
			log.Printf("session auth failed: status=401 laptopId=%s reason=%s\n", laptopID, reason)
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{
				"error":  "request timestamp out of range",
				"reason": reason,
			})
			return
		}

		if !isValidHexNonce(nonce) {
			reason := "invalid nonce"
			log.Printf("session auth failed: status=401 laptopId=%s reason=%s\n", laptopID, reason)
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{
				"error":  "invalid X-Laptop-Nonce header",
				"reason": reason,
			})
			return
		}

		var body []byte
		if c.Request.Body == nil {
			body = []byte{}
			c.Request.Body = io.NopCloser(bytes.NewReader(nil))
		} else {
			c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 1<<20)
			body, err = io.ReadAll(c.Request.Body)
			if err != nil {
				reason := "failed to read body"
				log.Printf("session auth failed: status=400 laptopId=%s reason=%s\n", laptopID, reason)
				c.AbortWithStatusJSON(http.StatusBadRequest, gin.H{
					"error":  "failed to read body or body exceeded 1MB limit",
					"reason": reason,
				})
				return
			}
			c.Request.Body = io.NopCloser(bytes.NewReader(body))
		}

		if laptopRepo == nil {
			reason := "laptop store unavailable"
			log.Printf("session auth failed: status=503 laptopId=%s reason=%s\n", laptopID, reason)
			c.AbortWithStatusJSON(http.StatusServiceUnavailable, gin.H{
				"error":  "laptop store unavailable",
				"reason": reason,
			})
			return
		}

		if nonceStore == nil {
			reason := "nonce store unavailable"
			log.Printf("session auth failed: status=503 laptopId=%s reason=%s\n", laptopID, reason)
			c.AbortWithStatusJSON(http.StatusServiceUnavailable, gin.H{
				"error":  "nonce store unavailable",
				"reason": reason,
			})
			return
		}

		laptop, err := laptopRepo.GetByID(c.Request.Context(), laptopID)
		if err != nil {
			if errors.Is(err, repository.ErrLaptopNotFound) {
				reason := "laptop not found"
				log.Printf("session auth failed: status=401 laptopId=%s reason=%s\n", laptopID, reason)
				c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{
					"error":  "unknown laptop",
					"reason": reason,
				})
				return
			}
			reason := "laptop store unavailable"
			log.Printf("session auth failed: status=503 laptopId=%s reason=%s\n", laptopID, reason)
			c.AbortWithStatusJSON(http.StatusServiceUnavailable, gin.H{
				"error":  "laptop store unavailable",
				"reason": reason,
			})
			return
		}

		sig, err := base64.StdEncoding.DecodeString(sigB64)
		if err != nil {
			reason := "bad signature"
			log.Printf("session auth failed: status=401 laptopId=%s reason=%s\n", laptopID, reason)
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{
				"error":  "malformed signature",
				"reason": reason,
			})
			return
		}

		canonical := BuildCanonicalRequestString(
			c.Request.Method,
			c.Request.URL.EscapedPath(),
			tsStr,
			nonce,
			body,
		)

		if err := crypto.VerifyRequestSignature(laptop.PublicKeyPEM, []byte(canonical), sig); err != nil {
			reason := "bad signature"
			log.Printf("session auth failed: status=401 laptopId=%s reason=%s\n", laptopID, reason)
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{
				"error":  "signature verification failed",
				"reason": reason,
			})
			return
		}

		nonceKey := fmt.Sprintf("laptop_nonce:%s:%s", laptopID, strings.ToLower(nonce))
		claimed, err := nonceStore.ClaimNonce(c.Request.Context(), nonceKey, nonceTTL)
		if err != nil {
			reason := "nonce store unavailable"
			log.Printf("session auth failed: status=503 laptopId=%s reason=%s\n", laptopID, reason)
			c.AbortWithStatusJSON(http.StatusServiceUnavailable, gin.H{
				"error":  "nonce store unavailable",
				"reason": reason,
			})
			return
		}
		if !claimed {
			reason := "reused nonce"
			log.Printf("session auth failed: status=401 laptopId=%s reason=%s\n", laptopID, reason)
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{
				"error":  "nonce already used",
				"reason": reason,
			})
			return
		}

		c.Set("laptopID", laptop.ID)
		c.Set("laptop", laptop)
		c.Next()
	}
}
