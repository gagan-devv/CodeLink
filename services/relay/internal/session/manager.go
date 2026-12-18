package session

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

const (
	DefaultMaxConnections = 2000
	MaxClientsPerSession  = 4
)

var (
	ErrHostAlreadyConnected      = errors.New("session already has a host connection")
	ErrCompanionAlreadyConnected = errors.New("session already has a companion connection")
	ErrTooManyClients            = errors.New("session client limit reached")
	ErrMaxConnectionsReached     = errors.New("max concurrent connections reached")
)

type internalSession struct {
	mu        sync.RWMutex
	ID        string
	Host      *Connection
	Companion *Connection
	Clients   map[string]*Connection
}

type Manager struct {
	mu         sync.RWMutex
	sessions   map[string]*internalSession
	maxConns   int
	totalConns int
}

func NewManager() *Manager {
	return NewManagerWithMaxConns(DefaultMaxConnections)
}

func NewManagerWithMaxConns(maxConns int) *Manager {
	if maxConns <= 0 {
		maxConns = DefaultMaxConnections
	}
	return &Manager{
		sessions: make(map[string]*internalSession),
		maxConns: maxConns,
	}
}

func (m *Manager) Register(conn *Connection) error {
	m.mu.Lock()
	defer m.mu.Unlock()

	if m.maxConns > 0 && m.totalConns >= m.maxConns {
		return ErrMaxConnectionsReached
	}

	sess, ok := m.sessions[conn.SessionID]
	created := false
	if !ok {
		sess = &internalSession{
			ID:      conn.SessionID,
			Clients: make(map[string]*Connection),
		}
		m.sessions[conn.SessionID] = sess
		created = true
	}

	sess.mu.Lock()
	defer sess.mu.Unlock()

	switch conn.Role {
	case RoleHost:
		if sess.Host != nil {
			if created {
				delete(m.sessions, conn.SessionID)
			}
			return ErrHostAlreadyConnected
		}
		sess.Host = conn
	case RoleCompanion:
		if sess.Companion != nil {
			if created {
				delete(m.sessions, conn.SessionID)
			}
			return ErrCompanionAlreadyConnected
		}
		sess.Companion = conn
	case RoleClient:
		if len(sess.Clients) >= MaxClientsPerSession {
			if created {
				delete(m.sessions, conn.SessionID)
			}
			return ErrTooManyClients
		}
		sess.Clients[conn.ID] = conn
	default:
		if created {
			delete(m.sessions, conn.SessionID)
		}
		return fmt.Errorf("unknown connection role: %q", conn.Role)
	}
	m.totalConns++
	return nil
}

func (m *Manager) Unregister(conn *Connection) {
	m.mu.Lock()
	defer m.mu.Unlock()

	sess, ok := m.sessions[conn.SessionID]
	if !ok {
		return
	}

	sess.mu.Lock()
	defer sess.mu.Unlock()

	removed := false
	switch conn.Role {
	case RoleHost:
		if sess.Host != nil && sess.Host.ID == conn.ID {
			sess.Host = nil
			removed = true
		}
	case RoleCompanion:
		if sess.Companion != nil && sess.Companion.ID == conn.ID {
			sess.Companion = nil
			removed = true
		}
	case RoleClient:
		if _, exists := sess.Clients[conn.ID]; exists {
			delete(sess.Clients, conn.ID)
			removed = true
		}
	}

	if removed && m.totalConns > 0 {
		m.totalConns--
	}

	if sess.Host == nil && sess.Companion == nil && len(sess.Clients) == 0 {
		delete(m.sessions, conn.SessionID)
	}
}

func (m *Manager) Route(from *Connection, msg []byte) {
	m.mu.RLock()
	sess, ok := m.sessions[from.SessionID]
	m.mu.RUnlock()
	if !ok {
		return
	}

	sess.mu.RLock()
	defer sess.mu.RUnlock()

	switch from.Role {
	case RoleHost:
		for _, client := range sess.Clients {
			safeSend(client.SendCh, msg)
		}
	case RoleCompanion:
		// Route companion output frames (e.g. TERM_OUTPUT, TERM_ATTACH) to clients
		for _, client := range sess.Clients {
			safeSend(client.SendCh, msg)
		}
	case RoleClient:
		msgType, err := ParseMessageType(msg)
		if err == nil && IsTerminalMessageType(msgType) {
			if sess.Companion != nil {
				safeSend(sess.Companion.SendCh, msg)
			} else {
				// No companion connected: return error frame to client
				safeSend(from.SendCh, BuildCompanionNotConnectedError())
			}
			return
		}
		// Non-terminal frame routes to VS Code extension host
		if sess.Host != nil {
			safeSend(sess.Host.SendCh, msg)
		}
	}
}

func (m *Manager) WatchRevocations(ctx context.Context, rdb *redis.Client) {
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			m.checkRevocations(ctx, rdb)
		}
	}
}

func (m *Manager) checkRevocations(ctx context.Context, rdb *redis.Client) {
	m.mu.RLock()
	ids := make([]string, 0, len(m.sessions))
	for id := range m.sessions {
		ids = append(ids, id)
	}
	m.mu.RUnlock()

	for _, id := range ids {
		raw, err := rdb.Get(ctx, "session:"+id).Result()
		if err != nil {
			continue
		}
		var data struct {
			State string `json:"state"`
		}
		if json.Unmarshal([]byte(raw), &data) != nil {
			continue
		}
		if data.State == "revoked" {
			log.Printf("relay: session %s revoked - notifying connections", id)
			m.broadcastAndClose(id, revokedMsg)
		}
	}
}

func (m *Manager) broadcastAndClose(sessionID string, msg []byte) {
	m.mu.Lock()
	sess, ok := m.sessions[sessionID]
	if ok {
		delete(m.sessions, sessionID)
	}
	m.mu.Unlock()
	if !ok {
		return
	}

	sess.mu.Lock()
	removed := 0
	if sess.Host != nil {
		safeSend(sess.Host.SendCh, msg)
		sess.Host.CloseSend()
		sess.Host = nil
		removed++
	}
	if sess.Companion != nil {
		safeSend(sess.Companion.SendCh, msg)
		sess.Companion.CloseSend()
		sess.Companion = nil
		removed++
	}
	for id, c := range sess.Clients {
		safeSend(c.SendCh, msg)
		c.CloseSend()
		delete(sess.Clients, id)
		removed++
	}
	sess.mu.Unlock()

	if removed > 0 {
		m.mu.Lock()
		m.totalConns -= removed
		if m.totalConns < 0 {
			m.totalConns = 0
		}
		m.mu.Unlock()
	}
}

func (m *Manager) broadcast(sessionID string, msg []byte) {
	m.mu.RLock()
	sess, ok := m.sessions[sessionID]
	m.mu.RUnlock()
	if !ok {
		return
	}

	sess.mu.RLock()
	defer sess.mu.RUnlock()

	if sess.Host != nil {
		safeSend(sess.Host.SendCh, msg)
	}
	if sess.Companion != nil {
		safeSend(sess.Companion.SendCh, msg)
	}
	for _, c := range sess.Clients {
		safeSend(c.SendCh, msg)
	}
}

func safeSend(ch chan []byte, msg []byte) {
	defer func() { recover() }()
	select {
	case ch <- msg:
	default:

	}
}

var revokedMsg = func() []byte {
	b, _ := json.Marshal(map[string]interface{}{
		"v":       1,
		"type":    "SESSION_REVOKED",
		"payload": map[string]string{"reason": "host_requested"},
	})
	return b
}()
