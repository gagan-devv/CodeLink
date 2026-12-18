package middleware

import (
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
)

const defaultMaxKeys = 10000

// DefaultTrustedProxyCIDRs lists loopback, private (RFC1918/ULA), and CGNAT
// ranges used by Railway's internal edge proxies.
var DefaultTrustedProxyCIDRs = []string{
	"127.0.0.0/8",
	"::1/128",
	"10.0.0.0/8",
	"172.16.0.0/12",
	"192.168.0.0/16",
	"100.64.0.0/10",
	"fc00::/7",
}

// ParseTrustedProxies parses CIDR strings or bare IP addresses into []*net.IPNet.
func ParseTrustedProxies(cidrs []string) []*net.IPNet {
	nets := make([]*net.IPNet, 0, len(cidrs))
	for _, raw := range cidrs {
		s := strings.TrimSpace(raw)
		if s == "" {
			continue
		}
		if !strings.Contains(s, "/") {
			ip := net.ParseIP(s)
			if ip == nil {
				continue
			}
			bits := 32
			if ip.To4() == nil {
				bits = 128
			}
			nets = append(nets, &net.IPNet{IP: ip, Mask: net.CIDRMask(bits, bits)})
			continue
		}
		if _, ipNet, err := net.ParseCIDR(s); err == nil {
			nets = append(nets, ipNet)
		}
	}
	return nets
}

func isTrustedIP(ip net.IP, trusted []*net.IPNet) bool {
	if ip == nil {
		return false
	}
	for _, n := range trusted {
		if n.Contains(ip) {
			return true
		}
	}
	return false
}

func parseRemoteIP(remoteAddr string) net.IP {
	host := strings.TrimSpace(remoteAddr)
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	return net.ParseIP(host)
}

// ClientIP extracts the client IP from an HTTP request.
// When RemoteAddr belongs to an explicit trusted proxy, it inspects
// X-Forwarded-For and returns the rightmost untrusted hop (falling back to the
// leftmost hop if all hops are trusted). When RemoteAddr is not a trusted
// proxy, X-Forwarded-For is ignored and RemoteAddr's IP is returned directly.
func ClientIP(r *http.Request, trustedProxies []*net.IPNet) string {
	remoteIP := parseRemoteIP(r.RemoteAddr)
	if !isTrustedIP(remoteIP, trustedProxies) {
		if remoteIP != nil {
			return remoteIP.String()
		}
		return strings.TrimSpace(r.RemoteAddr)
	}

	xff := r.Header.Get("X-Forwarded-For")
	if xff == "" {
		return remoteIP.String()
	}

	parts := strings.Split(xff, ",")
	hops := make([]net.IP, 0, len(parts))
	for _, p := range parts {
		if ip := net.ParseIP(strings.TrimSpace(p)); ip != nil {
			hops = append(hops, ip)
		}
	}
	if len(hops) == 0 {
		return remoteIP.String()
	}

	// Walk from right to left so spoofed leftmost XFF entries cannot bypass
	// rate limits, returning the first hop not in trustedProxies.
	for i := len(hops) - 1; i >= 0; i-- {
		if !isTrustedIP(hops[i], trustedProxies) {
			return hops[i].String()
		}
	}
	return hops[0].String()
}

type tokenBucket struct {
	tokens     float64
	lastRefill time.Time
	lastSeen   time.Time
}

// RateLimiter is a thread-safe token-bucket rate limiter with a bounded,
// self-evicting key store.
type RateLimiter struct {
	mu             sync.Mutex
	buckets        map[string]*tokenBucket
	limit          int
	window         time.Duration
	maxKeys        int
	lastSweep      time.Time
	now            func() time.Time
	trustedProxies []*net.IPNet
}

// NewRateLimiter creates a token-bucket RateLimiter allowing limit requests per
// window per key, capping the key store at maxKeys (defaulting to 10000 if <= 0).
func NewRateLimiter(limit int, window time.Duration, maxKeys int, trustedProxies []*net.IPNet) *RateLimiter {
	if maxKeys <= 0 {
		maxKeys = defaultMaxKeys
	}
	now := time.Now
	return &RateLimiter{
		buckets:        make(map[string]*tokenBucket),
		limit:          limit,
		window:         window,
		maxKeys:        maxKeys,
		lastSweep:      now(),
		now:            now,
		trustedProxies: trustedProxies,
	}
}

// SetClock overrides the time source (intended for deterministic tests).
func (rl *RateLimiter) SetClock(now func() time.Time) {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	rl.now = now
	rl.lastSweep = now()
}

// Allow checks whether key has an available token and consumes one if so.
func (rl *RateLimiter) Allow(key string) bool {
	rl.mu.Lock()
	defer rl.mu.Unlock()

	now := rl.now()
	if now.Sub(rl.lastSweep) >= rl.window {
		rl.sweepExpiredLocked(now)
	}

	b, ok := rl.buckets[key]
	if !ok {
		if len(rl.buckets) >= rl.maxKeys {
			rl.sweepExpiredLocked(now)
		}
		if len(rl.buckets) >= rl.maxKeys {
			rl.evictOldestLocked()
		}
		b = &tokenBucket{
			tokens:     float64(rl.limit),
			lastRefill: now,
			lastSeen:   now,
		}
		rl.buckets[key] = b
	} else {
		elapsed := now.Sub(b.lastRefill)
		if elapsed > 0 && rl.window > 0 {
			refill := elapsed.Seconds() * (float64(rl.limit) / rl.window.Seconds())
			b.tokens += refill
			if b.tokens > float64(rl.limit) {
				b.tokens = float64(rl.limit)
			}
			b.lastRefill = now
		}
		b.lastSeen = now
	}

	if b.tokens < 1.0 {
		return false
	}
	b.tokens -= 1.0
	return true
}

// Len returns the current number of tracked keys in the store.
func (rl *RateLimiter) Len() int {
	rl.mu.Lock()
	defer rl.mu.Unlock()
	return len(rl.buckets)
}

func (rl *RateLimiter) sweepExpiredLocked(now time.Time) {
	for k, b := range rl.buckets {
		if now.Sub(b.lastSeen) > rl.window {
			delete(rl.buckets, k)
		}
	}
	rl.lastSweep = now
}

func (rl *RateLimiter) evictOldestLocked() {
	var oldestKey string
	var oldestTime time.Time
	first := true
	for k, b := range rl.buckets {
		if first || b.lastSeen.Before(oldestTime) {
			oldestKey = k
			oldestTime = b.lastSeen
			first = false
		}
	}
	if !first {
		delete(rl.buckets, oldestKey)
	}
}

// Middleware rate-limits requests keyed by trusted-proxy-aware client IP.
func (rl *RateLimiter) Middleware() gin.HandlerFunc {
	return rl.MiddlewareByKey(func(c *gin.Context) string {
		return ClientIP(c.Request, rl.trustedProxies)
	})
}

// MiddlewareByKey rate-limits requests using keyFn to derive the bucket key,
// falling back to client IP if keyFn returns an empty string.
func (rl *RateLimiter) MiddlewareByKey(keyFn func(*gin.Context) string) gin.HandlerFunc {
	return func(c *gin.Context) {
		key := ""
		if keyFn != nil {
			key = keyFn(c)
		}
		if key == "" {
			key = ClientIP(c.Request, rl.trustedProxies)
		}
		if !rl.Allow(key) {
			c.AbortWithStatusJSON(http.StatusTooManyRequests, gin.H{
				"error":  "rate limit exceeded",
				"reason": "rate limit exceeded",
			})
			return
		}
		c.Next()
	}
}
