package checks

import (
	"bytes"
	"context"
	"errors"
	"io/fs"
	"math"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"syscall"
	"time"

	"pk95uptime/internal/format"
	"pk95uptime/internal/js"
	"pk95uptime/internal/model"
)

// pingArgs: -W means seconds on Linux and milliseconds on macOS.
func pingArgs(host string, timeoutMs int64, goos string) []string {
	// macOS has a separate ping6 without -W. The deadline of the check still applies.
	if goos == "darwin" && js.IsIP(host) == 6 {
		return []string{"-n", "-c", "1", host}
	}
	wait := max(1, timeoutMs)
	if goos != "darwin" {
		wait = max(1, int64(math.Ceil(float64(timeoutMs)/1000)))
	}
	return []string{"-n", "-c", "1", "-W", strconv.FormatInt(wait, 10), host}
}

// pingCommand: on Linux, ping handles both address families itself.
func pingCommand(host, goos string) string {
	if goos == "darwin" && js.IsIP(host) == 6 {
		return "ping6"
	}
	return "ping"
}

var (
	pingTime         = regexp.MustCompile(`time[=<]\s*([\d.]+)`)
	pingNotPermitted = regexp.MustCompile(`(?i)not permitted|permission denied`)
	pingUnknownHost  = regexp.MustCompile(`(?i)unknown host|cannot resolve|name or service not known|temporary failure in name resolution`)
)

func pingLatency(output string) *int64 {
	match := pingTime.FindStringSubmatch(output)
	if match == nil {
		return nil
	}
	value, err := strconv.ParseFloat(match[1], 64)
	if err != nil {
		return nil
	}
	return model.Ptr(js.Round(value))
}

func describePing(err error, stderr, host string) string {
	switch {
	case errors.Is(err, exec.ErrNotFound), errors.Is(err, fs.ErrNotExist):
		return "Das Programm ping ist nicht installiert"
	case pingNotPermitted.MatchString(stderr):
		return "Keine Berechtigung für Ping (NET_RAW fehlt)"
	case pingUnknownHost.MatchString(stderr):
		return "Host " + format.Clean(host, 100) + " nicht gefunden"
	}
	return "Keine Antwort von " + format.Clean(host, 100)
}

func checkPing(ctx context.Context, config model.MonitorConfig, timeout time.Duration) model.CheckResult {
	if !IsValidHost(config.Host) {
		return failure("Ungültiger Hostname", nil, nil)
	}
	return withDeadline(ctx, timeout, func(ctx context.Context) model.CheckResult {
		var stdout, stderr bytes.Buffer
		cmd := exec.CommandContext(ctx, pingCommand(config.Host, runtime.GOOS), pingArgs(config.Host, timeout.Milliseconds(), runtime.GOOS)...)
		cmd.Env = append(os.Environ(), "LC_ALL=C")
		cmd.Stdout, cmd.Stderr = &stdout, &stderr
		cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
		cmd.WaitDelay = time.Second
		if err := cmd.Run(); err != nil {
			return failure(describePing(err, stderr.String(), config.Host), nil, nil)
		}
		return up("Antwort erhalten", pingLatency(stdout.String()), nil)
	})
}
