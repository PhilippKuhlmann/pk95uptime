// PK95 Uptime watches services and tells when one is down.
//
//go:debug x509negativeserial=1
package main

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
	_ "time/tzdata" // TZ works without time zone files on the system

	"pk95uptime/internal/app"
	"pk95uptime/internal/config"
	"pk95uptime/internal/demo"
	"pk95uptime/internal/log"
)

// version can be set when building: -ldflags "-X main.version=1.2.3".
var version string

//go:embed package.json
var packageJSON []byte

// dist holds the built interface ("npm run build"), or only .gitkeep.
//
//go:embed all:dist
var dist embed.FS

const (
	forceExit         = 15 * time.Second
	readHeaderTimeout = time.Minute
	idleTimeout       = 65 * time.Second
)

// appVersion is what Core shows and compares: APP_VERSION from the image (set from the release tag at
// build time), otherwise the one of the build, otherwise the one in package.json.
func appVersion() (string, error) {
	for _, candidate := range []string{os.Getenv("APP_VERSION"), version} {
		if candidate = strings.TrimPrefix(strings.TrimSpace(candidate), "v"); candidate != "" {
			return candidate, nil
		}
	}
	var manifest struct{ Version string }
	err := json.Unmarshal(packageJSON, &manifest)
	return manifest.Version, err
}

// webRoot is the built interface, nil without one.
func webRoot() (fs.FS, error) {
	web, err := fs.Sub(dist, "dist/web")
	if err != nil {
		return nil, err
	}
	if _, err := fs.Stat(web, "index.html"); errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	return web, nil
}

func main() {
	if len(os.Args) > 1 && os.Args[1] == "healthcheck" {
		os.Exit(healthcheck())
	}
	if err := run(); err != nil {
		log.Error("Start fehlgeschlagen", err)
		os.Exit(1)
	}
}

// healthcheck is for the container, which has no other program to ask with.
func healthcheck() int {
	port := os.Getenv("PORT")
	if port == "" {
		port = "3001"
	}
	client := http.Client{Timeout: 4 * time.Second}
	response, err := client.Get("http://" + net.JoinHostPort("127.0.0.1", port) + "/api/health")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	_ = response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return 1
	}
	return 0
}

func run() error {
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	number, err := appVersion()
	if err != nil {
		return err
	}
	web, err := webRoot()
	if err != nil {
		return err
	}
	a, err := app.Open(cfg, app.Options{Version: number, Web: web})
	if err != nil {
		return err
	}
	err = serve(cfg, a, web != nil)
	if closing := a.Close(); err == nil {
		err = closing
	}
	return err
}

func serve(cfg *config.Config, a *app.App, hasWeb bool) error {
	if cfg.Demo {
		log.Info("Demo-Modus: Beispieldaten, keine echten Prüfungen und Benachrichtigungen. Anmeldung: " + demo.Username + " / " + demo.Password)
	}
	if !hasWeb {
		log.Warn(`dist/web fehlt: Nur die API ist verfügbar. Mit "npm run build" entsteht die Oberfläche.`)
	}
	if cfg.Core != nil {
		// Under PK95 Core there is no own login: Core manages this instance with its service token.
		log.Info("Core-Modus: verwaltet von PK95 Core (" + cfg.Core.URL + ")")
	} else {
		setupToken, err := a.Auth.PrepareSetup()
		if err != nil {
			return err
		}
		if setupToken != "" {
			log.Info("Noch kein Administrator eingerichtet.")
			log.Info("Setup-Token für die Ersteinrichtung: " + setupToken)
		}
		if cfg.UIURLIgnored {
			log.Warn("PK95_UI_URL beginnt nicht mit https://: Passkeys bleiben aus.")
		}
	}

	stopSignals := make(chan os.Signal, 1)
	signal.Notify(stopSignals, syscall.SIGTERM, syscall.SIGINT)
	failed := make(chan error, 2)
	var servers []*http.Server
	listen := func(port int, handler http.Handler, started, broken string) error {
		listener, err := net.Listen("tcp", net.JoinHostPort(cfg.Host, fmt.Sprint(port)))
		if err != nil {
			return err
		}
		// No timeout for a whole answer: the live stream stays open.
		server := &http.Server{Handler: handler, ReadHeaderTimeout: readHeaderTimeout, IdleTimeout: idleTimeout}
		servers = append(servers, server)
		log.Info(fmt.Sprintf(started, listener.Addr()))
		go func() {
			if err := server.Serve(listener); !errors.Is(err, http.ErrServerClosed) {
				failed <- fmt.Errorf("%s: %w", broken, err)
			}
		}()
		return nil
	}

	a.Auth.WarmUp()
	if err := a.Start(); err != nil {
		return err
	}
	defer a.Stop()
	if err := listen(cfg.Port, a.HTTP, "PK95 Uptime läuft auf http://%s", "HTTP-Server fehlgeschlagen"); err != nil {
		return err
	}
	if cfg.PublicPort != 0 {
		// Only the public status pages, for a proxy on its own domain.
		if err := listen(cfg.PublicPort, a.HTTP.PublicHandler(), "Öffentliche Statusseiten auf http://%s/status", "HTTP-Server für die Statusseiten fehlgeschlagen"); err != nil {
			return err
		}
	}

	var name string
	select {
	case err := <-failed:
		return err
	case received := <-stopSignals:
		name = map[os.Signal]string{syscall.SIGTERM: "SIGTERM", syscall.SIGINT: "SIGINT"}[received]
	}
	log.Info(name + " empfangen, fahre herunter")
	time.AfterFunc(forceExit, func() {
		log.Error("Herunterfahren dauert zu lange, beende hart", nil)
		os.Exit(1)
	})
	closed := make(chan struct{})
	go func() {
		defer close(closed)
		for _, server := range servers {
			_ = server.Shutdown(context.Background())
		}
	}()
	// Stop ends the live streams; only then can open connections drain.
	a.Stop()
	for _, server := range servers {
		_ = server.Close()
	}
	<-closed
	log.Info("Beendet")
	return nil
}
