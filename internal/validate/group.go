package validate

import (
	_ "embed"
	"strings"
	"sync"
	"unicode"
)

// emoji.txt lists the emoji sequences that hold a joiner, a selector or tags, one per line. Those
// characters draw nothing and are refused everywhere else.
//
//go:generate node gen-emoji.mjs emoji.txt
//go:embed emoji.txt
var emojiList string

var emoji = sync.OnceValues(func() (sequences map[string]bool, longest int) {
	sequences = map[string]bool{}
	for sequence := range strings.Lines(emojiList) {
		sequence = strings.TrimSuffix(sequence, "\n")
		sequences[sequence] = true
		longest = max(longest, len([]rune(sequence)))
	}
	return sequences, longest
})

func withoutEmoji(name string) string {
	sequences, longest := emoji()
	runes := []rune(name)
	var rest strings.Builder
next:
	for i := 0; i < len(runes); i++ {
		for n := min(longest, len(runes)-i); n > 1; n-- {
			if sequences[string(runes[i:i+n])] {
				i += n - 1
				continue next
			}
		}
		rest.WriteRune(runes[i])
	}
	return rest.String()
}

// drawsNothing holds control and format characters, line separators, and whatever else is invisible
// (joiners, bidi overrides, fillers).
func drawsNothing(r rune) bool {
	return unicode.In(r, unicode.Cc, unicode.Cf, unicode.Zl, unicode.Zp, unicode.Variation_Selector, unicode.Other_Default_Ignorable_Code_Point)
}

// isBlank is fine inside a name, but a name of nothing else shows up as an empty header.
func isBlank(r rune) bool { return r == 0x2800 || unicode.In(r, unicode.Z, unicode.M) }

func isDrawableGroupName(name string) bool {
	if strings.ContainsFunc(withoutEmoji(name), drawsNothing) {
		return false
	}
	return name == "" || strings.ContainsFunc(name, func(r rune) bool { return !isBlank(r) })
}
