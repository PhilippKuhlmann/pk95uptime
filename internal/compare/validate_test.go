package compare

import (
	"bufio"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"reflect"
	"testing"
	"time"

	"pk95uptime/internal/js"
	"pk95uptime/internal/validate"
)

// given are the fields the caller sent, for the few that read the same when missing.
func validated(kind string, body any, given map[string]any, fields validate.Fields) any {
	switch kind {
	case "monitor":
		input := validate.Monitor(body, fields)
		out := map[string]any{
			"name": input.Name, "intervalSeconds": input.IntervalSeconds, "timeoutSeconds": input.TimeoutSeconds, "retries": input.Retries,
			"retryIntervalSeconds": input.RetryIntervalSeconds, "config": input.Config, "channelIds": input.ChannelIDs,
		}
		if input.Group != nil {
			out["group"] = *input.Group
		}
		return out
	case "rename":
		from, to := validate.GroupRename(body, fields)
		return map[string]any{"from": from, "to": to}
	case "test":
		input := validate.MonitorTest(body, fields)
		return map[string]any{"timeoutSeconds": input.TimeoutSeconds, "config": input.Config}
	case "channel":
		input := validate.Channel(body, fields)
		return map[string]any{"name": input.Name, "enabled": input.Enabled, "defaultForNewMonitors": input.DefaultForNewMonitors, "config": input.Config}
	case "chats":
		token, channelID := validate.TelegramChats(body, fields)
		out := map[string]any{}
		if token != "" {
			out["botToken"] = token
		}
		if given["channelId"] != nil || channelID != "" {
			out["channelId"] = channelID
		}
		return out
	case "page":
		return validate.StatusPage(body, fields)
	case "setup":
		input := validate.Setup(body, fields)
		return map[string]any{"setupToken": input.SetupToken, "username": input.Username, "password": input.Password}
	case "login":
		input := validate.Login(body, fields)
		out := map[string]any{"username": input.Username, "password": input.Password}
		if given["remember"] != nil {
			out["remember"] = input.Remember
		}
		return out
	case "password":
		current, next := validate.PasswordChange(body, fields)
		return map[string]any{"currentPassword": current, "newPassword": next}
	}
	panic(kind)
}

// TestValidation checks random request bodies like 1.8.0 does: the same messages for the same fields,
// and the same cleaned-up input.
func TestValidation(t *testing.T) {
	nodeRoot(t)
	seed := time.Now().UnixNano()%1_000_000 + 1
	cmd := exec.Command("node", "schemas.mts", "20000", fmt.Sprint(seed))
	cmd.Stderr = os.Stderr
	output, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	lines := bufio.NewScanner(output)
	lines.Buffer(nil, 1<<24)
	count, valid, different := 0, 0, 0
	for lines.Scan() {
		var want struct {
			K, Raw string
			Fields map[string]string
			Data   map[string]any
		}
		if err := json.Unmarshal(lines.Bytes(), &want); err != nil {
			t.Fatal(err)
		}
		count++
		body, err := validate.Decode([]byte(want.Raw))
		if err != nil {
			t.Fatalf("%.300s: %v", want.Raw, err)
		}
		fields := validate.Fields{}
		out := validated(want.K, body, want.Data, fields)
		if !maps.Equal(fields, want.Fields) {
			t.Errorf("%s %.400s\n  node: %v\n  go:   %v", want.K, want.Raw, want.Fields, fields)
			different++
		} else if len(fields) == 0 {
			valid++
			raw, err := js.JSON(out)
			if err != nil {
				t.Fatal(err)
			}
			var got map[string]any
			if err := json.Unmarshal(raw, &got); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, want.Data) {
				t.Errorf("%s\n  node: %v\n  go:   %v", want.K, want.Data, got)
				different++
			}
		}
		if different > 20 {
			break
		}
	}
	if different <= 20 {
		if err := cmd.Wait(); err != nil {
			t.Fatal(err)
		}
	}
	t.Logf("seed %d: %d inputs, %d of them valid", seed, count, valid)
	if count == 0 {
		t.Fatal("no inputs")
	}
}
