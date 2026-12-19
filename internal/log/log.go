// Package log is a minimal logger. Callers must never pass secrets; push tokens, session tokens and
// channel credentials stay out of the log. The one deliberate exception is the setup token, which
// has to reach the operator through the log (see docs/SPEC.md).
package log

import (
	"fmt"
	"io"
	"os"
	"sync"
	"time"
)

var (
	mu     sync.Mutex
	stdout io.Writer = os.Stdout
	stderr io.Writer = os.Stderr
)

// Redirect sends all output to w until the returned function is called. For tests.
func Redirect(w io.Writer) func() {
	mu.Lock()
	defer mu.Unlock()
	oldOut, oldErr := stdout, stderr
	stdout, stderr = w, w
	return func() {
		mu.Lock()
		defer mu.Unlock()
		stdout, stderr = oldOut, oldErr
	}
}

func write(errors bool, level, message string) {
	mu.Lock()
	defer mu.Unlock()
	w := stdout
	if errors {
		w = stderr
	}
	fmt.Fprintf(w, "%s %s %s\n", time.Now().UTC().Format("2006-01-02T15:04:05.000Z"), level, message)
}

func Info(message string) { write(false, "INFO ", message) }
func Warn(message string) { write(true, "WARN ", message) }

func Error(message string, err error) {
	if err != nil {
		message += ": " + err.Error()
	}
	write(true, "ERROR", message)
}
