package httpapi

import (
	"bytes"
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"path"
	"regexp"
	"strings"
	"time"

	"pk95uptime/internal/log"
)

var (
	// The public pages of the web app, as in web/src/main.tsx.
	statusPagePath = regexp.MustCompile(`^/status(?:/[^/]+)?/?$`)
	// Icons in the web root, theme script and logo of the UI kit under /ui.
	interfaceFile = regexp.MustCompile(`(?i)^/(?:ui/(?:logos/)?)?[^/]+\.[a-z0-9]+$`)
)

// contentTypes of the files a build contains.
var contentTypes = map[string]string{
	".css":         "text/css; charset=utf-8",
	".html":        "text/html; charset=utf-8",
	".ico":         "image/x-icon",
	".jpg":         "image/jpeg",
	".js":          "text/javascript; charset=utf-8",
	".json":        "application/json",
	".map":         "application/json",
	".png":         "image/png",
	".svg":         "image/svg+xml; charset=utf-8",
	".txt":         "text/plain; charset=utf-8",
	".webmanifest": "application/manifest+json",
	".webp":        "image/webp",
	".woff":        "font/woff",
	".woff2":       "font/woff2",
}

// serveInterface answers with the built interface. Client-side routes get index.html.
func (c *request) serveInterface() error {
	isAsset := strings.HasPrefix(c.path, "/assets/")
	if c.server.Config.Core != nil && !statusPagePath.MatchString(c.path) && !isAsset && !interfaceFile.MatchString(c.path) {
		// The admin interface lives in PK95 Core now. Public status pages and the files they load stay.
		return c.text(404, "PK95 Uptime wird über PK95 Core verwaltet.")
	}
	if c.server.Web != nil && (c.r.Method == "GET" || c.r.Method == "HEAD") {
		name, content := c.findFile()
		if content == nil && !isAsset {
			name = "index.html"
			content = readFile(c.server.Web, name)
		}
		if content != nil {
			c.serveFile(name, content, isAsset)
			return nil
		}
	}
	// A missing asset stays a 404, because HTML under a script URL only causes a confusing MIME error.
	return c.text(404, "Nicht gefunden")
}

func readFile(files fs.FS, name string) []byte {
	if !fs.ValidPath(name) {
		return nil
	}
	content, err := fs.ReadFile(files, name)
	if err != nil {
		return nil // also for a directory
	}
	return content
}

func (c *request) findFile() (name string, content []byte) {
	if strings.ContainsAny(c.path, "%\\") || strings.Contains(c.path, "//") {
		return "", nil
	}
	name = strings.Trim(c.path, "/")
	if name != "" && !strings.HasSuffix(c.path, "/") {
		if content := readFile(c.server.Web, name); content != nil {
			return name, content
		}
	}
	name = path.Join(name, "index.html")
	return name, readFile(c.server.Web, name)
}

func (c *request) serveFile(name string, content []byte, isAsset bool) {
	contentType := contentTypes[strings.ToLower(path.Ext(name))]
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	c.header.Set("Content-Type", contentType)
	// Vite puts a content hash into every file name under /assets.
	if isAsset && !strings.HasSuffix(name, "index.html") {
		c.header.Set("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		c.header.Set("Cache-Control", "no-cache")
	}
	c.stream = func() { http.ServeContent(c.w, c.r, "", time.Time{}, bytes.NewReader(content)) }
}

// publicEntries are the entry chunk and the chunk of the public page. Never the admin chunk.
var publicEntries = []string{"index.html", "src/public/PublicStatus.tsx"}

// publicAssets lists the files under /assets the public page needs, with what they import, from the
// Vite manifest of the build. Empty when there is no build, or the manifest is missing.
func publicAssets(web fs.FS) (map[string]bool, error) {
	files := map[string]bool{}
	if web == nil {
		return files, nil
	}
	raw, err := fs.ReadFile(web, ".vite/manifest.json")
	if errors.Is(err, fs.ErrNotExist) {
		log.Warn("dist/web/.vite/manifest.json fehlt: Der öffentliche Port liefert keine Dateien der Oberfläche aus.")
		return files, nil
	}
	if err != nil {
		return nil, err
	}
	var manifest map[string]struct {
		File                 string
		CSS, Assets, Imports []string
	}
	if err := json.Unmarshal(raw, &manifest); err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	var visit func(key string)
	visit = func(key string) {
		chunk, known := manifest[key]
		if !known || seen[key] {
			return
		}
		seen[key] = true
		for _, file := range append(append([]string{chunk.File}, chunk.CSS...), chunk.Assets...) {
			files["/"+file] = true
		}
		// Static imports only: dynamic imports of the entry include the admin interface.
		for _, imported := range chunk.Imports {
			visit(imported)
		}
	}
	for _, entry := range publicEntries {
		visit(entry)
	}
	return files, nil
}
