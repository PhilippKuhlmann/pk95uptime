// Package passkeys stores the passkeys of the one interface user and checks them, as in PK95 Core:
// discoverable credentials, user verification preferred, attestation none. Origin, relying party id,
// challenge and signature are checked by go-webauthn. Keys, challenges and credentials are never logged.
package passkeys

import (
	"container/list"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	"filippo.io/mldsa"
	"github.com/go-webauthn/webauthn/protocol"
	"github.com/go-webauthn/webauthn/protocol/webauthncbor"
	"github.com/go-webauthn/webauthn/protocol/webauthncose"
	"github.com/google/uuid"

	"pk95uptime/internal/auth"
	"pk95uptime/internal/js"
	"pk95uptime/internal/store"
)

// allowCrossOrigin: a frame on another site is not refused here, but one that names that site is. The
// interface cannot be framed at all (frame-ancestors).
const allowCrossOrigin = true

const (
	ChallengeTTL  = 5 * time.Minute
	maxChallenges = 10_000
	NameMax       = 60
)

// authenticators names common passkey providers by AAGUID; anything else shows no name.
var authenticators = map[string]string{
	"fbfc3007-154e-4ecc-8c0b-6e020557d7bd": "iCloud-Schlüsselbund",
	"dd4ec289-e01d-41c9-bb89-70fa845d4bf2": "iCloud-Schlüsselbund",
	"ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4": "Google Passwortmanager",
	"adce0002-35bc-c60a-648b-0b25f1f05503": "Chrome auf dem Mac",
	"08987058-cadc-4b81-b6e1-30de50dcbe96": "Windows Hello",
	"9ddd1817-af5a-4672-a2b9-3e3dd95000a9": "Windows Hello",
	"6028b017-b1d4-4c02-b4b3-afcdafc96bb2": "Windows Hello",
	"bada5566-a7aa-401f-bd96-45619a55120d": "1Password",
	"d548826e-79b4-db40-a3d8-11116f7e8349": "Bitwarden",
	"531126d6-e717-415c-9320-3d9aa6981239": "Dashlane",
	"50726f74-6f6e-5061-7373-50726f746f6e": "Proton Pass",
	"0ea242b4-43c4-4a1b-8b17-dd6d0b6baec6": "Keeper",
	"53414d53-554e-4700-0000-000000000000": "Samsung Pass",
	"cb69481e-8ff7-4039-93ec-0a2729a154a8": "YubiKey 5",
	"ee882879-721c-4913-9775-3dfcce97072a": "YubiKey 5",
	"fa2b99dc-9e39-4257-8f92-4a30d23c4118": "YubiKey 5",
}

// Challenges are used once and expire after 5 minutes. Kept in memory: a restart only voids open
// ceremonies. Belongs to the holder of the loop lock.
type Challenges struct {
	now     func() int64
	order   *list.List
	entries map[string]*list.Element
}

type challenge struct {
	key, value string
	expiresAt  int64
}

func NewChallenges(now func() int64) *Challenges {
	return &Challenges{now: now, order: list.New(), entries: map[string]*list.Element{}}
}

func (c *Challenges) remove(e *list.Element) challenge {
	entry := c.order.Remove(e).(challenge)
	delete(c.entries, entry.key)
	return entry
}

func (c *Challenges) Put(key, value string) {
	now := c.now()
	if len(c.entries) >= maxChallenges {
		// All live equally long, so the expired ones are at the front. Still full: drop the oldest, so
		// the store never grows without bound.
		for e := c.order.Front(); e != nil && e.Value.(challenge).expiresAt <= now; e = c.order.Front() {
			c.remove(e)
		}
		if len(c.entries) >= maxChallenges {
			c.remove(c.order.Front())
		}
	}
	if e := c.entries[key]; e != nil {
		c.remove(e)
	}
	c.entries[key] = c.order.PushBack(challenge{key, value, now + ChallengeTTL.Milliseconds()})
}

// Take returns the challenge once; afterwards, or after 5 minutes, it is gone ("").
func (c *Challenges) Take(key string) string {
	e := c.entries[key]
	if e == nil {
		return ""
	}
	entry := c.remove(e)
	if entry.expiresAt <= c.now() {
		return ""
	}
	return entry.value
}

// Item is a passkey as the account page shows it. Times are in seconds.
type Item struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	Authenticator string `json:"authenticator"`
	CreatedAt     int64  `json:"created_at"`
	LastUsedAt    int64  `json:"last_used_at"`
}

// Error carries a German message for the user.
type Error string

func (e Error) Error() string { return string(e) }

type RelyingParty struct{ Origin, ID, Name string }

type Service struct {
	db  *store.DB
	now func() int64
}

func NewService(db *store.DB, now func() int64) *Service { return &Service{db, now} }

func (s *Service) List(userID string) ([]Item, error) {
	items, err := store.All(s.db, func(r store.Scanner) (Item, error) {
		var item Item
		var aaguid string
		err := r.Scan(&item.ID, &item.Name, &aaguid, &item.CreatedAt, &item.LastUsedAt)
		item.Authenticator = authenticators[strings.ToLower(aaguid)]
		item.CreatedAt /= 1000
		item.LastUsedAt /= 1000
		return item, err
	}, "SELECT id, name, aaguid, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at, id", userID)
	if items == nil {
		items = []Item{}
	}
	return items, err
}

func (s *Service) Delete(userID, id string) (bool, error) {
	result, err := s.db.Exec("DELETE FROM passkeys WHERE id = ? AND user_id = ?", id, userID)
	if err != nil {
		return false, err
	}
	n, err := result.RowsAffected()
	return n > 0, err
}

// userHandle is a stable random user handle, created on first use.
func (s *Service) userHandle(userID string) (string, error) {
	var handle *string
	if err := s.db.QueryRow("SELECT webauthn_user_id FROM users WHERE id = ?", userID).Scan(&handle); err != nil {
		return "", err
	}
	if handle != nil && *handle != "" {
		return *handle, nil
	}
	created := auth.RandomToken(32)
	return created, s.db.Run("UPDATE users SET webauthn_user_id = ? WHERE id = ?", created, userID)
}

// ML-DSA-44. go-webauthn checks its signatures only when built with Go 1.27, so authenticate does it.
const algMLDSA44 = -48

var algorithms = []int{algMLDSA44, -35, -8, -7, -257}

type (
	credentialRef struct {
		ID         string   `json:"id"`
		Transports []string `json:"transports"`
		Type       string   `json:"type"`
	}
	algorithm struct {
		Alg  int    `json:"alg"`
		Type string `json:"type"`
	}
	registrationOptions struct {
		Challenge string `json:"challenge"`
		RP        struct {
			Name string `json:"name"`
			ID   string `json:"id"`
		} `json:"rp"`
		User struct {
			ID          string `json:"id"`
			Name        string `json:"name"`
			DisplayName string `json:"displayName"`
		} `json:"user"`
		PubKeyCredParams       []algorithm     `json:"pubKeyCredParams"`
		Timeout                int             `json:"timeout"`
		Attestation            string          `json:"attestation"`
		ExcludeCredentials     []credentialRef `json:"excludeCredentials"`
		AuthenticatorSelection struct {
			ResidentKey        string `json:"residentKey"`
			UserVerification   string `json:"userVerification"`
			RequireResidentKey bool   `json:"requireResidentKey"`
		} `json:"authenticatorSelection"`
		Extensions struct {
			CredProps bool `json:"credProps"`
		} `json:"extensions"`
		Hints []string `json:"hints"`
	}
	loginOptions struct {
		RPID             string          `json:"rpId"`
		Challenge        string          `json:"challenge"`
		AllowCredentials []credentialRef `json:"allowCredentials"`
		Timeout          int             `json:"timeout"`
		UserVerification string          `json:"userVerification"`
	}
)

// RegistrationOptions returns the options for the browser and the challenge inside them.
func (s *Service) RegistrationOptions(rp RelyingParty, userID, username string) (options any, challenge string, err error) {
	var o registrationOptions
	o.Challenge = auth.RandomToken(32)
	o.RP.Name, o.RP.ID = rp.Name, rp.ID
	if o.User.ID, err = s.userHandle(userID); err != nil {
		return nil, "", err
	}
	o.User.Name, o.User.DisplayName = username, username
	for _, alg := range algorithms {
		o.PubKeyCredParams = append(o.PubKeyCredParams, algorithm{alg, "public-key"})
	}
	o.Timeout = 60_000
	o.Attestation = "none"
	o.ExcludeCredentials, err = store.All(s.db, func(r store.Scanner) (credentialRef, error) {
		ref := credentialRef{Type: "public-key", Transports: []string{}}
		var transports string
		if err := r.Scan(&ref.ID, &transports); err != nil {
			return ref, err
		}
		ref.Transports = stringsOf([]byte(transports))
		return ref, nil
	}, "SELECT id, transports FROM passkeys WHERE user_id = ?", userID)
	if err != nil {
		return nil, "", err
	}
	if o.ExcludeCredentials == nil {
		o.ExcludeCredentials = []credentialRef{}
	}
	o.AuthenticatorSelection.ResidentKey = "required"
	o.AuthenticatorSelection.UserVerification = "preferred"
	o.AuthenticatorSelection.RequireResidentKey = true
	o.Extensions.CredProps = true
	o.Hints = []string{}
	return o, o.Challenge, nil
}

// stringsOf reads a JSON array and keeps its strings.
func stringsOf(raw []byte) []string {
	var values []any
	_ = json.Unmarshal(raw, &values)
	out := []string{}
	for _, value := range values {
		if text, ok := value.(string); ok {
			out = append(out, text)
		}
	}
	return out
}

const errRegister = Error("Der Passkey ließ sich nicht anlegen. Bitte versuche es noch einmal.")

// Register checks the answer of the browser and stores the new passkey.
func (s *Service) Register(rp RelyingParty, userID, name string, response json.RawMessage, challenge string) (*Item, error) {
	parsed, err := protocol.ParseCredentialCreationResponseBytes(response)
	if err != nil {
		return nil, errRegister
	}
	params := make([]protocol.CredentialParameter, 0, len(algorithms))
	for _, alg := range algorithms {
		params = append(params, protocol.CredentialParameter{Type: protocol.PublicKeyCredentialType, Algorithm: webauthncose.COSEAlgorithmIdentifier(alg)})
	}
	_, err = parsed.Verify(challenge, rp.ID, []string{rp.Origin}, nil, nil, protocol.TopOriginImplicitVerificationMode,
		allowCrossOrigin, false, true, nil, params, protocol.AttestationPolicy{}, protocol.SignaturePolicy{})
	if err != nil {
		return nil, errRegister
	}
	data := parsed.Response.AttestationObject.AuthData
	aaguid, err := uuid.FromBytes(data.AttData.AAGUID)
	if err != nil {
		return nil, errRegister
	}
	id := parsed.ID

	var count int
	if err := s.db.QueryRow("SELECT COUNT(*) FROM passkeys WHERE id = ?", id).Scan(&count); err != nil {
		return nil, err
	}
	if count > 0 {
		return nil, Error("Auf diesem Gerät gibt es schon einen Passkey für dein Konto.")
	}
	var extra struct {
		Response struct {
			Transports json.RawMessage `json:"transports"`
		} `json:"response"`
	}
	_ = json.Unmarshal(response, &extra)
	transports, err := js.JSON(stringsOf(extra.Response.Transports))
	if err != nil {
		return nil, err
	}
	now := s.now()
	err = s.db.Run("INSERT INTO passkeys (id, user_id, public_key, counter, transports, aaguid, name, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)",
		id, userID, data.AttData.CredentialPublicKey, int64(data.Counter), string(transports), aaguid.String(), name, now)
	if err != nil {
		return nil, err
	}
	return &Item{ID: id, Name: name, Authenticator: authenticators[aaguid.String()], CreatedAt: now / 1000}, nil
}

// LoginOptions returns the options for the browser and the challenge inside them.
func (s *Service) LoginOptions(rp RelyingParty) (options any, challenge string) {
	o := loginOptions{RPID: rp.ID, Challenge: auth.RandomToken(32), AllowCredentials: []credentialRef{}, Timeout: 60_000, UserVerification: "preferred"}
	return o, o.Challenge
}

const (
	errUnknown = Error("Dieser Passkey gilt hier nicht (mehr). Melde dich mit deinem Passwort an und lege ihn neu an.")
	errLogin   = Error("Der Passkey ließ sich nicht prüfen. Bitte versuche es noch einmal.")
)

type storedKey struct {
	id, userID string
	publicKey  []byte
	counter    int64
}

// Authenticate returns the user id of a valid assertion, otherwise an Error.
func (s *Service) Authenticate(rp RelyingParty, response json.RawMessage, challenge string) (string, error) {
	var claim struct {
		ID       string `json:"id"`
		Response struct {
			UserHandle json.RawMessage `json:"userHandle"`
		} `json:"response"`
	}
	if err := json.Unmarshal(response, &claim); err != nil {
		return "", errLogin
	}
	key, err := store.One(s.db, func(r store.Scanner) (storedKey, error) {
		var k storedKey
		err := r.Scan(&k.id, &k.userID, &k.publicKey, &k.counter)
		return k, err
	}, "SELECT id, user_id, public_key, counter FROM passkeys WHERE id = ?", claim.ID)
	if err != nil {
		return "", err
	}
	if key == nil {
		return "", errUnknown
	}
	if claim.Response.UserHandle != nil {
		handle, err := s.userHandle(key.userID)
		if err != nil {
			return "", err
		}
		var given string
		if json.Unmarshal(claim.Response.UserHandle, &given) != nil || given != handle {
			return "", errUnknown
		}
	}

	parsed, err := protocol.ParseCredentialRequestResponseBytes(response)
	if err != nil {
		return "", errLogin
	}
	counter := int64(parsed.Response.AuthenticatorData.Counter)
	// A counter that does not go up belongs to a copied passkey. Most passkeys have none and stay at 0.
	if (counter > 0 || key.counter > 0) && counter <= key.counter {
		return "", errLogin
	}
	if err := verifyAssertion(parsed, rp, challenge, key.publicKey); err != nil {
		return "", errLogin
	}
	if err := s.db.Run("UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?", counter, s.now(), key.id); err != nil {
		return "", err
	}
	return key.userID, nil
}

func verifyAssertion(parsed *protocol.ParsedCredentialAssertionData, rp RelyingParty, challenge string, publicKey []byte) error {
	origins := []string{rp.Origin}
	var key struct {
		Algorithm int64  `cbor:"3,keyasint"`
		Public    []byte `cbor:"-1,keyasint"`
	}
	if err := webauthncbor.Unmarshal(publicKey, &key); err != nil || key.Algorithm != algMLDSA44 {
		return parsed.Verify(challenge, rp.ID, "", origins, nil, nil, protocol.TopOriginImplicitVerificationMode,
			allowCrossOrigin, false, true, publicKey, protocol.SignaturePolicy{})
	}

	err := parsed.Response.CollectedClientData.Verify(challenge, protocol.AssertCeremony, origins, nil, nil, protocol.TopOriginImplicitVerificationMode, allowCrossOrigin)
	if err != nil {
		return err
	}
	rpIDHash := sha256.Sum256([]byte(rp.ID))
	if err := parsed.Response.AuthenticatorData.Verify(rpIDHash[:], nil, false, true); err != nil {
		return err
	}
	public, err := mldsa.NewPublicKey(mldsa.MLDSA44(), key.Public)
	if err != nil {
		return err
	}
	clientData := sha256.Sum256(parsed.Raw.AssertionResponse.ClientDataJSON)
	return mldsa.Verify(public, slices.Concat(parsed.Raw.AssertionResponse.AuthenticatorData, clientData[:]), parsed.Response.Signature, nil)
}

// LoginKey binds the browser's login challenge to its CSRF cookie, the one value it has before
// signing in.
func LoginKey(csrf string) string {
	sum := sha256.Sum256([]byte(csrf))
	return "login:" + hex.EncodeToString(sum[:])
}

func RegisterKey(session *auth.Session) string { return "register:" + session.TokenHash }

// IsMessage reports whether err is meant for the user.
func IsMessage(err error) (string, bool) {
	var message Error
	if errors.As(err, &message) {
		return string(message), true
	}
	return "", false
}
