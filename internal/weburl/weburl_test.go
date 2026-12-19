package weburl

import "testing"

func TestParse(t *testing.T) {
	u, err := Parse(" HTTPS://us%65r:p%40ss@Bücher.example:443/a/../b?q=1#teil ")
	if err != nil {
		t.Fatal(err)
	}
	user, password, ok := u.Credentials()
	if u.Origin() != "https://xn--bcher-kva.example" || u.Pathname() != "/b" || u.Search() != "?q=1" || !u.IsHTTP() || !ok || user != "user" || password != "p@ss" ||
		u.WithoutCredentials() != "https://xn--bcher-kva.example/b?q=1#teil" {
		t.Errorf("got %s", u.Href())
	}
	if u, err := Parse("http://[2001:DB8::1]:8080/"); err != nil || u.Host() != "[2001:db8::1]:8080" || u.BareHost() != "2001:db8::1" || u.Port() != "8080" {
		t.Errorf("got %v, %v", u, err)
	}
	for _, broken := range []string{"", "kein url", "//example.com", "http://", "http://a b/"} {
		if u, err := Parse(broken); err == nil {
			t.Errorf("%q: got %s", broken, u.Href())
		}
	}
	if next, err := ParseRef(u, "../c"); err != nil || next.Pathname() != "/c" {
		t.Errorf("got %v, %v", next, err)
	}
	if next, err := ParseRef(u, "//other.example/d"); err != nil || next.Origin() != "https://other.example" {
		t.Errorf("got %v, %v", next, err)
	}
}
