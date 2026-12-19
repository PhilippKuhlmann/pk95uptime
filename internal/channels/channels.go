// Package channels stores the notification channels. Their secrets never leave it towards a client.
package channels

import (
	"encoding/json"
	"fmt"

	"github.com/google/uuid"

	"pk95uptime/internal/js"
	"pk95uptime/internal/model"
	"pk95uptime/internal/store"
)

// secret points to the write-only field of a channel type and says what to tell when it is missing.
// required is empty for the optional e-mail password.
func secret(c *model.ChannelConfig) (value *string, field, required string) {
	switch c.Type {
	case "telegram":
		return &c.BotToken, "botToken", "Bitte den Bot-Token angeben"
	case "discord", "slack":
		return &c.WebhookURL, "webhookUrl", "Bitte die Webhook-URL angeben"
	}
	return &c.Password, "password", ""
}

// Stored is a channel including its secrets. Must never be serialised to a client.
type Stored struct {
	ID      string
	Name    string
	Enabled bool
	Config  model.ChannelConfig
}

// ValidationError maps input paths to German messages.
type ValidationError struct{ Fields map[string]string }

func (e *ValidationError) Error() string { return "channel validation failed" }

// mergeSecrets applies "an absent secret keeps the stored value" and checks required secrets.
func mergeSecrets(config model.ChannelConfig, stored *model.ChannelConfig) (model.ChannelConfig, error) {
	value, field, required := secret(&config)
	if *value == "" && stored != nil && stored.Type == config.Type {
		previous, _, _ := secret(stored)
		*value = *previous
	}
	if *value == "" && required != "" {
		return config, &ValidationError{map[string]string{"config." + field: required}}
	}
	return config, nil
}

type Store struct{ db *store.DB }

func NewStore(db *store.DB) *Store { return &Store{db} }

const columns = "c.id, c.name, c.enabled, c.default_for_new, c.config, c.last_success_at, c.last_error_at, c.last_error"

// scan reads a channel with its secrets still in place.
func scan(r store.Scanner) (model.Channel, error) {
	var c model.Channel
	var config string
	if err := r.Scan(&c.ID, &c.Name, &c.Enabled, &c.DefaultForNewMonitors, &config, &c.LastSuccessAt, &c.LastErrorAt, &c.LastError); err != nil {
		return c, err
	}
	if err := json.Unmarshal([]byte(config), &c.Config); err != nil {
		return c, fmt.Errorf("configuration of channel %s: %w", c.ID, err)
	}
	return c, nil
}

func public(c model.Channel) model.Channel {
	c.SecretsSet = []string{}
	value, field, _ := secret(&c.Config)
	if *value != "" {
		c.SecretsSet = append(c.SecretsSet, field)
		*value = ""
	}
	return c
}

func stored(c model.Channel) Stored { return Stored{c.ID, c.Name, c.Enabled, c.Config} }

func (s *Store) row(id string) (*model.Channel, error) {
	return store.One(s.db, scan, "SELECT "+columns+" FROM channels c WHERE c.id = ?", id)
}

func (s *Store) List() ([]model.Channel, error) {
	rows, err := store.All(s.db, scan, "SELECT "+columns+" FROM channels c ORDER BY c.name COLLATE NOCASE, c.id")
	list := make([]model.Channel, len(rows))
	for i, row := range rows {
		list[i] = public(row)
	}
	return list, err
}

// Get returns nil for an unknown id.
func (s *Store) Get(id string) (*model.Channel, error) {
	row, err := s.row(id)
	if err != nil || row == nil {
		return nil, err
	}
	return model.Ptr(public(*row)), nil
}

func (s *Store) GetStored(id string) (*Stored, error) {
	row, err := s.row(id)
	if err != nil || row == nil {
		return nil, err
	}
	return model.Ptr(stored(*row)), nil
}

func (s *Store) Exists(id string) (bool, error) {
	row, err := s.row(id)
	return row != nil, err
}

// Create returns a *ValidationError when a required secret is missing.
func (s *Store) Create(input model.ChannelInput, now int64) (*model.Channel, error) {
	config, err := mergeSecrets(input.Config, nil)
	if err != nil {
		return nil, err
	}
	raw, err := js.JSON(config)
	if err != nil {
		return nil, err
	}
	id := uuid.NewString()
	err = s.db.Run("INSERT INTO channels (id, name, type, enabled, default_for_new, config, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
		id, input.Name, config.Type, input.Enabled, input.DefaultForNewMonitors, string(raw), now)
	if err != nil {
		return nil, err
	}
	return s.Get(id)
}

// Update returns nil for an unknown id.
func (s *Store) Update(id string, input model.ChannelInput) (updated *model.Channel, err error) {
	err = s.db.Transaction(func() error {
		existing, err := s.row(id)
		if err != nil || existing == nil {
			return err
		}
		config, err := mergeSecrets(input.Config, &existing.Config)
		if err != nil {
			return err
		}
		raw, err := js.JSON(config)
		if err != nil {
			return err
		}
		err = s.db.Run("UPDATE channels SET name = ?, type = ?, enabled = ?, default_for_new = ?, config = ? WHERE id = ?",
			input.Name, config.Type, input.Enabled, input.DefaultForNewMonitors, string(raw), id)
		if err != nil {
			return err
		}
		updated, err = s.Get(id)
		return err
	})
	return updated, err
}

func (s *Store) Delete(id string) (bool, error) {
	result, err := s.db.Exec("DELETE FROM channels WHERE id = ?", id)
	if err != nil {
		return false, err
	}
	n, err := result.RowsAffected()
	return n > 0, err
}

func (s *Store) EnabledForMonitor(monitorID string) ([]Stored, error) {
	rows, err := store.All(s.db, scan, `SELECT `+columns+` FROM channels c
		JOIN monitor_channels mc ON mc.channel_id = c.id
		WHERE mc.monitor_id = ? AND c.enabled = 1`, monitorID)
	list := make([]Stored, len(rows))
	for i, row := range rows {
		list[i] = stored(row)
	}
	return list, err
}

func (s *Store) RecordSuccess(id string, at int64) error {
	return s.db.Run("UPDATE channels SET last_success_at = ?, last_error = NULL, last_error_at = NULL WHERE id = ?", at, id)
}

// RecordError: scrubbed must already be free of secrets; see notify.Scrub.
func (s *Store) RecordError(id string, at int64, scrubbed string) error {
	return s.db.Run("UPDATE channels SET last_error = ?, last_error_at = ? WHERE id = ?", scrubbed, at, id)
}
