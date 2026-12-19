package auth

import "testing"

// A hash 1.8.0 wrote with the scrypt of Node.js.
const fromNode = "scrypt$32768$8$3$U0NiQRG1gvd4p8K2OrNr6w$_TYLEPpiVwaA40OYiiPtf-dKNKFXoJuAQlZEn-sr2Xs"

func TestPasswords(t *testing.T) {
	const password = "Größe-测试-🔑 1"
	own, err := HashPassword(password)
	if err != nil {
		t.Fatal(err)
	}
	for _, stored := range []string{fromNode, own} {
		for candidate, want := range map[string]bool{password: true, password + " ": false, "": false} {
			if got, err := VerifyPassword(candidate, stored); err != nil || got != want {
				t.Errorf("%q with %s: got %v, %v", candidate, stored, got, err)
			}
		}
	}
	for _, broken := range []string{"", "klartext", "bcrypt$1$2$3$aa$bb", "scrypt$x$8$3$aa$bb", "scrypt$32768$8$3$$"} {
		if got, _ := VerifyPassword("", broken); got {
			t.Errorf("accepted %q", broken)
		}
	}
}

func TestCSRFMatches(t *testing.T) {
	token := NewCSRFToken()
	if !CSRFMatches(token, token) || CSRFMatches(token, NewCSRFToken()) || CSRFMatches("", "") || NewCSRFToken() == token {
		t.Error("CSRF tokens")
	}
}
