package format

import (
	"testing"
	"time"
)

func TestPercent(t *testing.T) {
	check := func(good, total int64, want float64) {
		t.Helper()
		if got := Percent(good, total); got == nil || *got != want {
			t.Errorf("%d of %d: want %v, got %v", good, total, want, got)
		}
	}
	// Exactly 100 only when nothing failed, and always rounded down.
	check(5, 5, 100)
	check(1_000_000, 1_000_000, 100)
	check(999_999, 1_000_000, 99.99)
	check(9_999_999_999, 10_000_000_000, 99.99)
	check(2, 3, 66.66)
	check(9_998, 10_000, 99.98)
	check(19_997, 20_000, 99.98)
	check(0, 3, 0)
	for good := range int64(10_001) {
		check(good, 10_000, float64(good)/100)
	}
	for total := int64(2); total <= 5000; total += 7 {
		if *Percent(total-1, total) >= 100 {
			t.Errorf("a failure in %d checks does not show", total)
		}
	}
	if Percent(0, 0) != nil {
		t.Error("no data has no value")
	}
}

func TestMoment(t *testing.T) {
	at := time.Date(2026, 12, 22, 9, 5, 0, 0, time.Local).UnixMilli()
	if got := Moment(at); got != "am 22.12. um 09:05 Uhr" {
		t.Errorf("got %q", got)
	}
}
