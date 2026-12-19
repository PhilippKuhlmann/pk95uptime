package js

import (
	"math"
	"testing"
)

// The expected values are those of Node.js.

func TestText(t *testing.T) {
	if Len("aä🔑") != 4 || Trim("\ufeff\u00a0 a b\u2003\n") != "a b" {
		t.Error("Len or Trim")
	}
	for n, want := range []string{"", "a", "a\uFFFD", "a🔑", "a🔑b", "a🔑b"} {
		if got := Cut("a🔑b", n); got != want {
			t.Errorf("Cut %d: got %q", n, got)
		}
	}
}

func TestNumbers(t *testing.T) {
	for text, want := range map[string]float64{"": 0, " 12 ": 12, "1e3": 1000, ".5": 0.5, "5.": 5, "0x10": 16, "-3": -3, "Infinity": math.Inf(1)} {
		if got := Number(text); got != want {
			t.Errorf("%q: got %v", text, got)
		}
	}
	for _, text := range []string{"abc", "1_000", "0x", "1,5", "12px", "inf", "nan", "-0x10"} {
		if got := Number(text); !math.IsNaN(got) {
			t.Errorf("%q: got %v", text, got)
		}
	}
	for x, want := range map[float64]int64{2.5: 3, -2.5: -2, 0.49: 0, -0.5: 0} {
		if got := Round(x); got != want {
			t.Errorf("Round %v: got %d", x, got)
		}
	}
}

func TestURIComponents(t *testing.T) {
	const text = "a b/c+d?ä🔑(!)"
	const encoded = "a%20b%2Fc%2Bd%3F%C3%A4%F0%9F%94%91(!)"
	if got := EncodeURIComponent(text); got != encoded {
		t.Errorf("got %s", got)
	}
	if got, ok := DecodeURIComponent(encoded); got != text || !ok {
		t.Errorf("got %s", got)
	}
	for _, broken := range []string{"%", "%4", "%zz", "%ff"} {
		if got, ok := DecodeURIComponent(broken); ok {
			t.Errorf("%s: got %q", broken, got)
		}
	}
}

func TestJSONAndIP(t *testing.T) {
	if got, err := JSON(map[string]string{"a": "<b>&"}); err != nil || string(got) != `{"a":"<b>&"}` {
		t.Errorf("got %s, %v", got, err)
	}
	for text, want := range map[string]int{"192.0.2.1": 4, "2001:db8::1": 6, "::ffff:192.0.2.1": 6, "fe80::1%eth0": 6, "192.0.2": 0, "192.0.2.01": 0, "example.com": 0, "": 0} {
		if got := IsIP(text); got != want {
			t.Errorf("%q: got %d", text, got)
		}
	}
}
