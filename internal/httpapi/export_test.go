package httpapi

// Routes lists "METHOD pattern" of every route, so that the tests cover one added later too.
func (s *Server) Routes() (list []string) {
	for _, r := range s.routes {
		list = append(list, r.method+" "+r.pattern)
	}
	return list
}

var (
	NormalizeIP = normalizeIP
	NetworkOf   = networkOf
)
