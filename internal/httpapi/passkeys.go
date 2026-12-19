package httpapi

import (
	"fmt"
	"strings"

	"pk95uptime/internal/auth"
	"pk95uptime/internal/demo"
	"pk95uptime/internal/format"
	"pk95uptime/internal/js"
	"pk95uptime/internal/log"
	"pk95uptime/internal/passkeys"
	"pk95uptime/internal/validate"
)

// The passkey paths of PK95 Core's UI kit (ui-kit/README.md → Passkeys), for the own interface: login
// with a passkey, and on /account the list to add and remove them. Without PK95_UI_URL (https), and
// under PK95 Core, every one of them answers 404.

const passkeysUnavailable = "Passkeys sind hier nicht eingerichtet: Die App braucht dafür ihre Adresse mit HTTPS (PK95_UI_URL)."

func isPasskeyPath(path string) bool {
	return under(path, "/login/passkey") || strings.HasPrefix(path, "/account/")
}

func (s *Server) passkeyRoutes() []route {
	return []route{
		on("GET", "/login/passkey/options", (*request).passkeyLoginOptions),
		on("POST", "/login/passkey", (*request).passkeyLogin),
		on("GET", "/account/passkeys", (*request).listPasskeys),
		on("GET", "/account/passkeys/options", confirmed((*request).passkeyRegistrationOptions)),
		on("POST", "/account/passkeys", confirmed((*request).registerPasskey)),
		on("DELETE", "/account/passkeys/:id", confirmed((*request).deletePasskey)),
		on("POST", "/account/confirm", (*request).confirmPassword),
	}
}

func (c *request) guardPasskeys() (done bool, err error) {
	config := c.server.Config
	if config.Core != nil {
		return false, fail(404, managedByCore)
	}
	if config.UI == nil && !config.Demo {
		return false, fail(404, passkeysUnavailable)
	}
	if c.r.Method != "GET" && c.r.Method != "HEAD" {
		if err := c.assertJSONSameOrigin(c.r.Method != "DELETE"); err != nil {
			return false, err
		}
		if err := c.assertCSRF(); err != nil {
			return false, err
		}
	}
	if strings.HasPrefix(c.path, "/account/") {
		if err := c.requireCookieSession(); err != nil {
			return false, err
		}
	}
	// The list shows none, and the options for a new or existing passkey are refused too. Writing
	// requests do not get here (package demo).
	if config.Demo {
		c.header.Set("Cache-Control", "no-store")
		if c.r.Method == "GET" && c.path == "/account/passkeys" {
			return true, c.json(200, []passkeys.Item{})
		}
		return false, fail(403, demo.Locked)
	}
	c.limit = maxPasskeyBody
	if c.r.ContentLength > c.limit {
		c.header.Set("Cache-Control", "no-store")
		return false, errTooLarge
	}
	return false, nil
}

func (c *request) relyingParty() passkeys.RelyingParty {
	ui := c.server.Config.UI
	return passkeys.RelyingParty{Origin: ui.Origin, ID: ui.RPID, Name: "PK95 Uptime"}
}

// confirmed: adding and removing need the password confirmed in the last 15 minutes.
func confirmed(handle handler) handler {
	return func(c *request) error {
		if !c.server.Auth.PasswordConfirmedRecently(c.session) {
			return fail(423, "Bitte bestätige zuerst dein Passwort.")
		}
		return handle(c)
	}
}

// readPasskey answers a wrong body with 422: to the page it is an invalid passkey, not a form with
// fields.
func readPasskey[T any](c *request, what func(any, validate.Fields) T, message string) (T, error) {
	input, err := read(c, what)
	if err != nil && err != error(errTooLarge) {
		return input, fail(422, message)
	}
	return input, err
}

type passkeyOptions struct {
	Options any `json:"options"`
}

func (c *request) passkeyLoginOptions() error {
	csrf := c.csrfCookie()
	options, challenge := c.server.Passkeys.LoginOptions(c.relyingParty())
	c.server.challenges.Put(passkeys.LoginKey(csrf), challenge)
	return c.json(200, passkeyOptions{options})
}

// asMessage turns an error meant for the user into a 422.
func asMessage(err error) error {
	if message, ok := passkeys.IsMessage(err); ok {
		return fail(422, message)
	}
	return err
}

func (c *request) passkeyLogin() error {
	refund, err := c.reserveAttempt("login")
	if err != nil {
		return err
	}
	input, err := readPasskey(c, validate.PasskeyLogin, "Der Passkey ließ sich nicht prüfen. Bitte versuche es noch einmal.")
	if err != nil {
		return err
	}
	challenge := c.server.challenges.Take(passkeys.LoginKey(c.cookie(auth.CSRFCookie)))
	if challenge == "" {
		return fail(422, "Die Anmeldung mit Passkey ist abgelaufen. Bitte versuche es noch einmal.")
	}
	credential, err := js.JSON(input.Credential)
	if err != nil {
		return err
	}
	userID, err := c.server.Passkeys.Authenticate(c.relyingParty(), credential, challenge)
	if err != nil {
		if _, ok := passkeys.IsMessage(err); ok {
			// The address that counts for the rate limit. Never the credential or the challenge.
			log.Warn("Anmeldung mit Passkey fehlgeschlagen von " + format.Clean(c.clientIP(), 64))
		}
		return asMessage(err)
	}
	refund()
	if err := c.startSession(userID, auth.SessionOptions{Persistent: input.Remember}); err != nil {
		return err
	}
	return c.json(200, struct {
		Redirect string `json:"redirect"`
	}{"/"})
}

func (c *request) listPasskeys() error {
	list, err := c.server.Passkeys.List(c.session.UserID)
	if err != nil {
		return err
	}
	return c.json(200, list)
}

func (c *request) passkeyRegistrationOptions() error {
	options, challenge, err := c.server.Passkeys.RegistrationOptions(c.relyingParty(), c.session.UserID, c.session.Username)
	if err != nil {
		return err
	}
	c.server.challenges.Put(passkeys.RegisterKey(c.session), challenge)
	return c.json(200, passkeyOptions{options})
}

func (c *request) registerPasskey() error {
	input, err := readPasskey(c, validate.PasskeyRegister, "Der Passkey ließ sich nicht anlegen. Bitte versuche es noch einmal.")
	if err != nil {
		return err
	}
	if n := js.Len(input.Name); n < 1 || n > passkeys.NameMax {
		return fail(422, fmt.Sprintf("Bitte gib einen Namen mit 1 bis %d Zeichen an.", passkeys.NameMax))
	}
	challenge := c.server.challenges.Take(passkeys.RegisterKey(c.session))
	if challenge == "" {
		return fail(422, "Das Anlegen ist abgelaufen. Bitte versuche es noch einmal.")
	}
	credential, err := js.JSON(input.Credential)
	if err != nil {
		return err
	}
	item, err := c.server.Passkeys.Register(c.relyingParty(), c.session.UserID, input.Name, credential, challenge)
	if err != nil {
		return asMessage(err)
	}
	return c.json(201, item)
}

func (c *request) deletePasskey() error {
	deleted, err := c.server.Passkeys.Delete(c.session.UserID, c.params["id"])
	if err != nil {
		return err
	}
	if !deleted {
		return fail(404, "Diesen Passkey gibt es nicht.")
	}
	return c.noContent()
}

func (c *request) confirmPassword() error {
	password, err := readPasskey(c, validate.PasswordConfirm, "Das Passwort ist falsch.")
	if err != nil {
		return err
	}
	correct := false
	refund, err := c.checkPassword("confirm", func() (err error) {
		correct, err = c.server.Auth.VerifyCurrentPassword(c.session.UserID, password)
		return err
	})
	if err != nil {
		return err
	}
	if !correct {
		return fail(422, "Das Passwort ist falsch.")
	}
	refund()
	if err := c.server.Auth.ConfirmPassword(c.session.TokenHash); err != nil {
		return err
	}
	return c.noContent()
}
