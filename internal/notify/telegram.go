package notify

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"pk95uptime/internal/format"
	"pk95uptime/internal/model"
)

// A token must have this shape before it goes into a URL path.
var tokenPattern = regexp.MustCompile(`^\d+:[A-Za-z0-9_-]{20,}$`)

// ErrInvalidToken: Telegram does not know this bot, as opposed to a problem on the way there.
var ErrInvalidToken = &DeliveryError{"Telegram kennt diesen Bot-Token nicht", true}

type (
	rawChat struct {
		ID        any `json:"id"`
		Type      any `json:"type"`
		Title     any `json:"title"`
		FirstName any `json:"first_name"`
		LastName  any `json:"last_name"`
		Username  any `json:"username"`
	}
	rawEntry struct {
		Chat    *rawChat `json:"chat"`
		Message *struct {
			Chat *rawChat `json:"chat"`
		} `json:"message"`
		NewChatMember *struct {
			Status any `json:"status"`
		} `json:"new_chat_member"`
	}
)

var chatCarriers = []string{"message", "edited_message", "channel_post", "edited_channel_post", "my_chat_member", "chat_member", "callback_query"}

func text(value any) string {
	s, _ := value.(string)
	return s
}

func chatName(chat *rawChat) string {
	name := text(chat.Title)
	if name == "" {
		names := slices.DeleteFunc([]string{text(chat.FirstName), text(chat.LastName)}, func(s string) bool { return s == "" })
		name = strings.Join(names, " ")
	}
	if name == "" {
		name = text(chat.Username)
	}
	if name = format.Clean(name, 100); name == "" {
		return "Ohne Namen"
	}
	return name
}

func decode(raw []byte, into any) error {
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	return d.Decode(into)
}

// chatsFromUpdates lists the chats that recently wrote to the bot or added it, newest first.
func chatsFromUpdates(updates []map[string]json.RawMessage) []model.TelegramChat {
	chats := []model.TelegramChat{}
	for _, update := range updates {
		for _, carrier := range chatCarriers {
			var entry rawEntry
			if update[carrier] == nil || decode(update[carrier], &entry) != nil {
				continue
			}
			chat := entry.Chat
			if chat == nil && entry.Message != nil {
				chat = entry.Message.Chat
			}
			if chat == nil {
				continue
			}
			var id string
			switch value := chat.ID.(type) {
			case json.Number:
				id = value.String()
			case string:
				id = value
			default:
				continue
			}
			// A chat seen again moves to the end, and the list is reversed below.
			chats = slices.DeleteFunc(chats, func(c model.TelegramChat) bool { return c.ID == id })
			if carrier == "my_chat_member" && entry.NewChatMember != nil {
				// The bot was removed or blocked there, so it could not deliver anything.
				if status := text(entry.NewChatMember.Status); status == "left" || status == "kicked" {
					continue
				}
			}
			kind := "group"
			if t := text(chat.Type); t == "private" || t == "channel" {
				kind = t
			}
			chats = append(chats, model.TelegramChat{ID: id, Name: chatName(chat), Kind: kind})
		}
	}
	slices.Reverse(chats)
	return chats
}

// findTelegramChats asks Telegram who contacted the bot. Without an offset, getUpdates confirms
// nothing, and without allowed_updates it changes no setting of the bot, so another program using the
// same bot is not disturbed. Telegram keeps updates for 24 hours.
func (d Deps) findTelegramChats(botToken string) ([]model.TelegramChat, error) {
	if !tokenPattern.MatchString(botToken) {
		return nil, ErrInvalidToken
	}
	status, answer, err := d.request("GET", "https://api.telegram.org/bot"+botToken+"/getUpdates?limit=100&timeout=0", nil, 16<<20)
	switch {
	case err != nil:
		return nil, &DeliveryError{"Telegram nicht erreichbar: " + failureReason(err), false}
	case status == 401 || status == 404:
		return nil, ErrInvalidToken
	case status == 409:
		return nil, &DeliveryError{"Dieser Bot nutzt einen Webhook oder wird gerade von einem anderen Programm abgefragt. Trage die Chat-ID bitte von Hand ein.", true}
	case status < 200 || status > 299:
		return nil, &DeliveryError{fmt.Sprintf("Telegram antwortet mit HTTP %d", status), false}
	}
	var body struct {
		Result []map[string]json.RawMessage `json:"result"`
	}
	if err := json.Unmarshal(answer, &body); err != nil || body.Result == nil {
		return nil, &DeliveryError{"Telegram antwortet nicht wie erwartet", false}
	}
	return chatsFromUpdates(body.Result), nil
}
