// Package js holds the few rules of JavaScript strings and numbers that are visible in stored data
// and API answers. Versions up to 1.8 ran on Node.js; the same input must keep giving the same result.
package js

import (
	"bytes"
	"encoding/json"
	"math"
	"net/netip"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

// Len is the length in UTF-16 units, the length every limit of the API is counted in.
func Len(s string) int {
	n := 0
	for _, r := range s {
		n++
		if r > 0xffff {
			n++
		}
	}
	return n
}

// Cut returns at most the first n UTF-16 units. Half of a surrogate pair becomes U+FFFD, as it does
// when Node.js writes such a string out.
func Cut(s string, n int) string {
	if n <= 0 {
		return ""
	}
	units := 0
	for i, r := range s {
		if units == n {
			return s[:i]
		}
		units++
		if r > 0xffff {
			if units == n {
				return s[:i] + "\uFFFD"
			}
			units++
		}
	}
	return s
}

// IsSpace reports the characters String.prototype.trim removes.
func IsSpace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', ' ', 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff:
		return true
	}
	return r >= 0x2000 && r <= 0x200a
}

func Trim(s string) string { return strings.TrimFunc(s, IsSpace) }

// Round rounds halves up, as Math.round does.
func Round(x float64) int64 { return int64(math.Floor(x + 0.5)) }

var decimal = regexp.MustCompile(`^[+-]?(\d+\.?\d*([eE][+-]?\d+)?|\.\d+([eE][+-]?\d+)?)$`)

// Number converts like Number(string): NaN for anything that is not a number, 0 for blank text.
func Number(s string) float64 {
	s = Trim(s)
	switch s {
	case "":
		return 0
	case "Infinity", "+Infinity":
		return math.Inf(1)
	case "-Infinity":
		return math.Inf(-1)
	}
	if len(s) > 2 && s[0] == '0' {
		base := map[byte]int{'x': 16, 'X': 16, 'o': 8, 'O': 8, 'b': 2, 'B': 2}[s[1]]
		if base != 0 {
			if v, err := strconv.ParseUint(s[2:], base, 64); err == nil && s[2] != '+' {
				return float64(v)
			}
			return math.NaN()
		}
	}
	if !decimal.MatchString(s) {
		return math.NaN()
	}
	v, _ := strconv.ParseFloat(s, 64)
	return v
}

// IsInteger reports whether x is a finite whole number.
func IsInteger(x float64) bool { return !math.IsInf(x, 0) && !math.IsNaN(x) && x == math.Trunc(x) }

// JSON encodes v like JSON.stringify: no HTML escaping and no trailing newline.
func JSON(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

// EncodeURIComponent escapes like the JavaScript function of that name.
func EncodeURIComponent(s string) string {
	const hex = "0123456789ABCDEF"
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("-_.!~*'()", c) >= 0 {
			b.WriteByte(c)
			continue
		}
		b.WriteByte('%')
		b.WriteByte(hex[c>>4])
		b.WriteByte(hex[c&15])
	}
	return b.String()
}

// DecodeURIComponent returns false where the JavaScript function throws.
func DecodeURIComponent(s string) (string, bool) {
	if strings.IndexByte(s, '%') < 0 {
		return s, true
	}
	out := make([]byte, 0, len(s))
	for i := 0; i < len(s); i++ {
		if s[i] != '%' {
			out = append(out, s[i])
			continue
		}
		if i+2 >= len(s) {
			return "", false
		}
		v, err := strconv.ParseUint(s[i+1:i+3], 16, 8)
		if err != nil {
			return "", false
		}
		out = append(out, byte(v))
		i += 2
	}
	if !utf8.Valid(out) {
		return "", false
	}
	return string(out), true
}

var zone = regexp.MustCompile(`^[0-9a-zA-Z\-.:]+$`)

// IsIP is 4, 6, or 0 for anything that is not an IP address literal.
func IsIP(s string) int {
	addr, err := netip.ParseAddr(s)
	switch {
	case err != nil, addr.Zone() != "" && !zone.MatchString(addr.Zone()):
		return 0
	case addr.Is4():
		return 4
	}
	return 6
}
