// Package softkey is a software authenticator for tests: one P-256 key, "none" attestation and a
// counter that goes up.
package softkey

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"strings"
)

// ICloud is the AAGUID of Apple's password app.
const ICloud = "fbfc3007-154e-4ecc-8c0b-6e020557d7bd"

type Key struct {
	RPID, Origin string
	AAGUID       string
	ID           []byte
	Counter      uint32
	UserHandle   string
	// ClientData changes the client data before signing.
	ClientData func(map[string]any)

	key *ecdsa.PrivateKey
}

func New(rpID, origin string) *Key {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		panic(err)
	}
	id := make([]byte, 16)
	_, _ = rand.Read(id)
	return &Key{RPID: rpID, Origin: origin, AAGUID: ICloud, ID: id, key: key}
}

func encode(data []byte) string { return base64.RawURLEncoding.EncodeToString(data) }

func (k *Key) clientData(kind, challenge string) []byte {
	data := map[string]any{"type": kind, "challenge": challenge, "origin": k.Origin, "crossOrigin": false}
	if k.ClientData != nil {
		k.ClientData(data)
	}
	raw, err := json.Marshal(data)
	if err != nil {
		panic(err)
	}
	return raw
}

func (k *Key) authData(flags byte, attested []byte) []byte {
	hash := sha256.Sum256([]byte(k.RPID))
	data := append(hash[:], flags)
	data = binary.BigEndian.AppendUint32(data, k.Counter)
	return append(data, attested...)
}

// cose is the public key as CBOR: {1: 2, 3: -7, -1: 1, -2: x, -3: y}.
func (k *Key) cose() []byte {
	point, err := k.key.PublicKey.Bytes()
	if err != nil {
		panic(err)
	}
	out := []byte{0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20}
	out = append(out, point[1:33]...)
	out = append(out, 0x22, 0x58, 0x20)
	return append(out, point[33:]...)
}

// Register answers the options of navigator.credentials.create().
func (k *Key) Register(challenge, userID string) map[string]any {
	k.UserHandle = userID
	aaguid, err := hex.DecodeString(strings.ReplaceAll(k.AAGUID, "-", ""))
	if err != nil {
		panic(err)
	}
	attested := binary.BigEndian.AppendUint16(aaguid, uint16(len(k.ID)))
	attested = append(append(attested, k.ID...), k.cose()...)
	authData := k.authData(0x45, attested)
	// {"fmt": "none", "attStmt": {}, "authData": h'…'}
	object := []byte("\xa3\x63fmt\x64none\x67attStmt\xa0\x68authData\x58")
	object = append(append(object, byte(len(authData))), authData...)
	return map[string]any{
		"id": encode(k.ID), "rawId": encode(k.ID), "type": "public-key",
		"response": map[string]any{
			"clientDataJSON":    encode(k.clientData("webauthn.create", challenge)),
			"attestationObject": encode(object),
			"transports":        []string{"internal"},
		},
		"clientExtensionResults": map[string]any{},
	}
}

// Assert answers the options of navigator.credentials.get().
func (k *Key) Assert(challenge string) map[string]any {
	k.Counter++
	authData := k.authData(0x05, nil)
	clientData := k.clientData("webauthn.get", challenge)
	hash := sha256.Sum256(clientData)
	digest := sha256.Sum256(append(append([]byte{}, authData...), hash[:]...))
	signature, err := ecdsa.SignASN1(rand.Reader, k.key, digest[:])
	if err != nil {
		panic(err)
	}
	return map[string]any{
		"id": encode(k.ID), "rawId": encode(k.ID), "type": "public-key",
		"response": map[string]any{
			"authenticatorData": encode(authData),
			"clientDataJSON":    encode(clientData),
			"signature":         encode(signature),
			"userHandle":        k.UserHandle,
		},
		"clientExtensionResults": map[string]any{},
	}
}
