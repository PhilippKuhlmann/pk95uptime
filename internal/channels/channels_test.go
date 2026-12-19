package channels

import (
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"

	"pk95uptime/internal/model"
	"pk95uptime/internal/store"
)

var telegram = model.ChannelConfig{Type: "telegram", BotToken: "123456789:geheim", ChatID: "42"}

func open(t *testing.T) (*Store, *store.DB) {
	t.Helper()
	db, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return NewStore(db), db
}

func create(t *testing.T, s *Store, name string, enabled bool, config model.ChannelConfig) *model.Channel {
	t.Helper()
	channel, err := s.Create(model.ChannelInput{Name: name, Enabled: enabled, Config: config}, 1)
	if err != nil {
		t.Fatal(err)
	}
	return channel
}

func TestSecretsStayInside(t *testing.T) {
	s, _ := open(t)
	channel := create(t, s, "Kanal", true, telegram)
	list, err := s.List()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal([]any{channel, list})
	if err != nil || strings.Contains(string(raw), "geheim") || !reflect.DeepEqual(channel.SecretsSet, []string{"botToken"}) {
		t.Errorf("got %s, %v", raw, err)
	}
}

func TestUpdateKeepsSecrets(t *testing.T) {
	s, _ := open(t)
	id := create(t, s, "Kanal", true, telegram).ID
	for _, c := range []struct{ token, want string }{{"", "123456789:geheim"}, {"1:neu", "1:neu"}, {"", "1:neu"}} {
		config := model.ChannelConfig{Type: "telegram", BotToken: c.token, ChatID: "99"}
		if _, err := s.Update(id, model.ChannelInput{Name: "Kanal", Config: config}); err != nil {
			t.Fatal(err)
		}
		if got, err := s.GetStored(id); err != nil || got.Config.BotToken != c.want || got.Config.ChatID != "99" {
			t.Errorf("got %+v, %v", got, err)
		}
	}
}

func TestMissingSecrets(t *testing.T) {
	s, _ := open(t)
	var invalid *ValidationError
	if _, err := s.Create(model.ChannelInput{Config: model.ChannelConfig{Type: "telegram", ChatID: "1"}}, 1); !errors.As(err, &invalid) || invalid.Fields["config.botToken"] == "" {
		t.Errorf("got %v", err)
	}
	// Another type must not inherit the secret of the old one.
	id := create(t, s, "Kanal", true, model.ChannelConfig{Type: "discord", WebhookURL: "https://discord.com/api/webhooks/1/geheim"}).ID
	if _, err := s.Update(id, model.ChannelInput{Config: model.ChannelConfig{Type: "slack"}}); !errors.As(err, &invalid) {
		t.Errorf("got %v", err)
	}
}

func TestEnabledForMonitor(t *testing.T) {
	s, db := open(t)
	on, off := create(t, s, "an", true, telegram), create(t, s, "aus", false, telegram)
	create(t, s, "fremd", true, telegram)
	if err := db.Run(`INSERT INTO monitors (id, name, type, config, interval_seconds, timeout_seconds, retries, retry_interval_seconds, status, status_since, created_at)
		VALUES ('m', 'm', 'tcp', '{}', 60, 5, 0, 5, 'up', 0, 0)`); err != nil {
		t.Fatal(err)
	}
	for _, c := range []*model.Channel{on, off} {
		if err := db.Run("INSERT INTO monitor_channels (monitor_id, channel_id) VALUES ('m', ?)", c.ID); err != nil {
			t.Fatal(err)
		}
	}
	if got, err := s.EnabledForMonitor("m"); err != nil || len(got) != 1 || got[0].Name != "an" || got[0].Config.BotToken != telegram.BotToken {
		t.Errorf("got %+v, %v", got, err)
	}
}
