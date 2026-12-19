package demo

func Count() int { return len(samples) }

// Uptimes are the numbers PK95 Core shows for this monitor, over 7, 30 and 90 days.
func Uptimes(name string) (week, month, quarter float64) {
	for _, m := range samples {
		if m.name == name {
			return m.up7d, m.up30d, m.up90d
		}
	}
	return 0, 0, 0
}
