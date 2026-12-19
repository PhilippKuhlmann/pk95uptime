// Package auth holds the one interface user, its password and its sessions.
package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"golang.org/x/crypto/scrypt"

	"pk95uptime/internal/ratelimit"
	"pk95uptime/internal/store"
)

const (
	SessionCookie = "uptime_session"
	// CSRFCookie is the CSRF token of the browser (double submit): an HttpOnly cookie, and the same
	// value in the body of GET /api/auth/state. Every state-changing request sends it back as
	// X-CSRF-Token. Another site can neither read the cookie nor the answer, and cannot set the header
	// without a CORS preflight.
	CSRFCookie = "uptime_csrf"
	CSRFHeader = "X-CSRF-Token"
	CSRFTTL    = 400 * 24 * time.Hour

	// SessionTTL: "Angemeldet bleiben", the cookie lives 30 days, and so does the session (sliding).
	SessionTTL = 30 * 24 * time.Hour
	// ShortSessionTTL: without it the cookie ends with the browser, and the session after 12 hours
	// without use.
	ShortSessionTTL = 12 * time.Hour
	// confirmWindow: adding or removing a passkey needs the password confirmed this recently.
	confirmWindow = 15 * time.Minute
	// sessionRefreshAfter: sliding renewal writes at most once per hour, not on every request.
	sessionRefreshAfter = time.Hour
)

const scryptN, scryptR, scryptP, scryptKeyLen = 1 << 15, 8, 3, 32

// RandomToken is n random bytes as base64url.
func RandomToken(n int) string {
	raw := make([]byte, n)
	_, _ = rand.Read(raw) // never fails, see crypto/rand
	return base64.RawURLEncoding.EncodeToString(raw)
}

func NewCSRFToken() string { return RandomToken(32) }

// CSRFMatches compares the header with the cookie in constant time. Both must be present.
func CSRFMatches(header, cookie string) bool {
	return header != "" && cookie != "" && subtle.ConstantTimeCompare([]byte(header), []byte(cookie)) == 1
}

// HashPassword gives scrypt$N$r$p$salt$hash, so parameters can be raised later.
func HashPassword(password string) (string, error) {
	salt := make([]byte, 16)
	_, _ = rand.Read(salt)
	key, err := scrypt.Key([]byte(password), salt, scryptN, scryptR, scryptP, scryptKeyLen)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("scrypt$%d$%d$%d$%s$%s", scryptN, scryptR, scryptP,
		base64.RawURLEncoding.EncodeToString(salt), base64.RawURLEncoding.EncodeToString(key)), nil
}

// VerifyPassword is false for a stored value in another format.
func VerifyPassword(password, stored string) (bool, error) {
	parts := strings.Split(stored, "$")
	if len(parts) < 6 || parts[0] != "scrypt" {
		return false, nil
	}
	var params [3]int
	for i := range params {
		n, err := strconv.Atoi(parts[i+1])
		if err != nil {
			return false, nil
		}
		params[i] = n
	}
	salt, errSalt := base64.RawURLEncoding.DecodeString(parts[4])
	expected, errHash := base64.RawURLEncoding.DecodeString(parts[5])
	if errSalt != nil || errHash != nil || len(salt) == 0 || len(expected) == 0 {
		return false, nil
	}
	actual, err := scrypt.Key([]byte(password), salt, params[0], params[1], params[2], len(expected))
	if err != nil {
		return false, err
	}
	return subtle.ConstantTimeCompare(actual, expected) == 1, nil
}

func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// ConstantTimeEquals compares digests of equal length, so neither the content nor the length leaks
// through timing.
func ConstantTimeEquals(a, b string) bool {
	x, y := sha256.Sum256([]byte(a)), sha256.Sum256([]byte(b))
	return subtle.ConstantTimeCompare(x[:], y[:]) == 1
}

type Session struct {
	TokenHash string
	UserID    string
	Username  string
	// Renewed means the cookie lifetime was extended, so the cookie should be sent again.
	Renewed bool
	// Persistent is "Angemeldet bleiben": the cookie carries Max-Age, otherwise it ends with the browser.
	Persistent bool
	// PasswordConfirmedAt is the last password login or confirmation in this session, 0 if never.
	PasswordConfirmedAt int64
}

type SessionOptions struct{ Persistent, PasswordConfirmed bool }

// ErrAdminExists is returned when two setups raced.
var ErrAdminExists = errors.New("admin already exists")

// Service belongs to the holder of the loop lock. Password hashes are computed without it, inside the
// gate; those calls return a *ratelimit.BusyError when its queue is full.
type Service struct {
	db         *store.DB
	now        func() int64
	gate       *ratelimit.Gate
	setupToken string
	listeners  map[string]map[int]func()
	nextID     int
	// dummy is computed once per process and outside the gate.
	dummy func() string
}

func NewService(db *store.DB, now func() int64, gate *ratelimit.Gate) *Service {
	return &Service{db: db, now: now, gate: gate, listeners: map[string]map[int]func(){}, dummy: sync.OnceValue(func() string {
		hash, _ := HashPassword(RandomToken(16)) // the parameters are constant and valid
		return hash
	})}
}

func (s *Service) SetupRequired() (bool, error) {
	var count int
	err := s.db.QueryRow("SELECT COUNT(*) FROM users").Scan(&count)
	return count == 0, err
}

// PrepareSetup creates the one-time token if the instance has no admin yet, and returns it for the log.
func (s *Service) PrepareSetup() (string, error) {
	required, err := s.SetupRequired()
	if err != nil || !required {
		return "", err
	}
	s.setupToken = RandomToken(24)
	return s.setupToken, nil
}

func (s *Service) CheckSetupToken(candidate string) bool {
	expected := s.setupToken
	if expected == "" {
		// Compare against a throwaway value when nothing is set, to keep the timing the same.
		ConstantTimeEquals(candidate, RandomToken(24))
		return false
	}
	return ConstantTimeEquals(candidate, expected)
}

// ConsumeSetupToken burns the token before the password is hashed, so concurrent setup requests with
// the valid token cannot both create an admin. It returns the token, for restoring on failure.
func (s *Service) ConsumeSetupToken() string {
	token := s.setupToken
	s.setupToken = ""
	return token
}

func (s *Service) RestoreSetupToken(token string) { s.setupToken = token }

func (s *Service) hash(password string) (hash string, err error) {
	if busy := s.gate.Run("", func() { hash, err = HashPassword(password) }); busy != nil {
		return "", busy
	}
	return hash, err
}

func (s *Service) CreateAdmin(username, password string) (id string, err error) {
	hash, err := s.hash(password)
	if err != nil {
		return "", err
	}
	id = uuid.NewString()
	return id, s.db.Transaction(func() error {
		required, err := s.SetupRequired()
		if err != nil {
			return err
		}
		if !required {
			return ErrAdminExists
		}
		return s.db.Run("INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)", id, username, hash, s.now())
	})
}

// WarmUp computes the dummy hash ahead of time, so the first unknown login is not slower.
func (s *Service) WarmUp() { go s.dummy() }

type user struct{ id, hash string }

func scanUser(r store.Scanner) (user, error) {
	var u user
	err := r.Scan(&u.id, &u.hash)
	return u, err
}

// VerifyLogin returns the user id, or "". It spends the same work for an unknown user, so usernames
// cannot be guessed by timing.
func (s *Service) VerifyLogin(username, password, network string) (string, error) {
	found, err := store.One(s.db, scanUser, "SELECT id, password_hash FROM users WHERE username = ?", username)
	if err != nil {
		return "", err
	}
	matches := false
	busy := s.gate.Run(network, func() {
		if found != nil {
			matches, err = VerifyPassword(password, found.hash)
		} else {
			_, err = VerifyPassword(password, s.dummy())
		}
	})
	if busy != nil {
		return "", busy
	}
	if err != nil || found == nil || !matches {
		return "", err
	}
	return found.id, nil
}

func ttl(persistent bool) int64 {
	if persistent {
		return SessionTTL.Milliseconds()
	}
	return ShortSessionTTL.Milliseconds()
}

// CreateSession returns the cookie value. The database only holds its hash.
func (s *Service) CreateSession(userID string, options SessionOptions) (string, error) {
	token := RandomToken(32)
	now := s.now()
	var confirmed int64
	if options.PasswordConfirmed {
		confirmed = now
	}
	err := s.db.Run("INSERT INTO sessions (token_hash, user_id, created_at, expires_at, persistent, password_confirmed_at) VALUES (?, ?, ?, ?, ?, ?)",
		hashToken(token), userID, now, now+ttl(options.Persistent), options.Persistent, confirmed)
	return token, err
}

type sessionRow struct {
	Session
	expiresAt int64
}

func (s *Service) lookup(token string) (*sessionRow, error) {
	return store.One(s.db, func(r store.Scanner) (sessionRow, error) {
		var v sessionRow
		var persistent int64
		err := r.Scan(&v.TokenHash, &v.UserID, &v.expiresAt, &persistent, &v.PasswordConfirmedAt, &v.Username)
		v.Persistent = persistent == 1
		return v, err
	}, `SELECT s.token_hash, s.user_id, s.expires_at, s.persistent, s.password_confirmed_at, u.username
		FROM sessions s JOIN users u ON u.id = s.user_id
		WHERE s.token_hash = ? AND s.expires_at > ?`, hashToken(token), s.now())
}

// Authenticate resolves a cookie value and extends the session (30 days or 12 hours, sliding). It
// returns nil for an unknown or expired one.
func (s *Service) Authenticate(token string) (*Session, error) {
	row, err := s.lookup(token)
	if err != nil || row == nil {
		return nil, err
	}
	now := s.now()
	lifetime := ttl(row.Persistent)
	if row.expiresAt-now < lifetime-sessionRefreshAfter.Milliseconds() {
		if err := s.db.Run("UPDATE sessions SET expires_at = ? WHERE token_hash = ?", now+lifetime, row.TokenHash); err != nil {
			return nil, err
		}
		row.Renewed = true
	}
	return &row.Session, nil
}

// PeekUsername is for checks that must not extend the session. Nil without a valid one.
func (s *Service) PeekUsername(token string) (*string, error) {
	row, err := s.lookup(token)
	if err != nil || row == nil {
		return nil, err
	}
	return &row.Username, nil
}

// ConfirmPassword notes that the password was entered again in this session.
func (s *Service) ConfirmPassword(tokenHash string) error {
	return s.db.Run("UPDATE sessions SET password_confirmed_at = ? WHERE token_hash = ?", s.now(), tokenHash)
}

func (s *Service) PasswordConfirmedRecently(session *Session) bool {
	return session.PasswordConfirmedAt > 0 && s.now()-session.PasswordConfirmedAt < confirmWindow.Milliseconds()
}

func (s *Service) SessionActive(tokenHash string) (bool, error) {
	var count int
	err := s.db.QueryRow("SELECT COUNT(*) FROM sessions WHERE token_hash = ? AND expires_at > ?", tokenHash, s.now()).Scan(&count)
	return count > 0, err
}

func (s *Service) DeleteSession(tokenHash string) error {
	err := s.db.Run("DELETE FROM sessions WHERE token_hash = ?", tokenHash)
	if err == nil {
		s.sessionEnded(tokenHash)
	}
	return err
}

// OnSessionEnded calls listener as soon as this session is deleted, so that a live stream does not
// outlast its logout. Natural expiry does not fire this.
func (s *Service) OnSessionEnded(tokenHash string, listener func()) (unsubscribe func()) {
	s.nextID++
	id := s.nextID
	if s.listeners[tokenHash] == nil {
		s.listeners[tokenHash] = map[int]func(){}
	}
	s.listeners[tokenHash][id] = listener
	return func() {
		delete(s.listeners[tokenHash], id)
		if len(s.listeners[tokenHash]) == 0 {
			delete(s.listeners, tokenHash)
		}
	}
}

func (s *Service) sessionEnded(tokenHash string) {
	for _, listener := range s.listeners[tokenHash] {
		listener()
	}
}

func (s *Service) VerifyCurrentPassword(userID, password string) (matches bool, err error) {
	found, err := store.One(s.db, scanUser, "SELECT id, password_hash FROM users WHERE id = ?", userID)
	if err != nil || found == nil {
		return false, err
	}
	if busy := s.gate.Run("", func() { matches, err = VerifyPassword(password, found.hash) }); busy != nil {
		return false, busy
	}
	return matches, err
}

// ChangePassword also ends every session except the one making the change.
func (s *Service) ChangePassword(userID, newPassword, keepTokenHash string) error {
	hash, err := s.hash(newPassword)
	if err != nil {
		return err
	}
	var ended []string
	err = s.db.Transaction(func() error {
		if err := s.db.Run("UPDATE users SET password_hash = ? WHERE id = ?", hash, userID); err != nil {
			return err
		}
		ended, err = store.All(s.db, store.Value[string],
			"DELETE FROM sessions WHERE user_id = ? AND token_hash != ? RETURNING token_hash", userID, keepTokenHash)
		return err
	})
	if err != nil {
		return err
	}
	for _, tokenHash := range ended {
		s.sessionEnded(tokenHash)
	}
	return nil
}
