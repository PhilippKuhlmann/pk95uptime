package notify

import (
	"encoding/json"
	"errors"
	"net/url"
	"reflect"
	"strings"
	"syscall"
	"testing"

	"pk95uptime/internal/model"
)

const (
	privateChat = `{"id":42,"type":"private","first_name":"Alex","last_name":"M"}`
	groupChat   = `{"id":-1001234567890,"type":"supergroup","title":"Ops"}`
	channelChat = `{"id":-100555,"type":"channel","title":"Alarme"}`
)

func TestChatsFromUpdates(t *testing.T) {
	member := func(chat, status string) string {
		return `{"my_chat_member":{"chat":` + chat + `,"new_chat_member":{"status":"` + status + `"}}}`
	}
	inMessage := func(chat string) string { return `{"message":{"chat":` + chat + `}}` }
	alex := model.TelegramChat{ID: "42", Name: "Alex M", Kind: "private"}
	ops := model.TelegramChat{ID: "-1001234567890", Name: "Ops", Kind: "group"}
	for _, c := range []struct {
		name    string
		updates []string
		want    []model.TelegramChat
	}{
		{"every kind of update, newest first, no duplicates",
			[]string{inMessage(privateChat), member(groupChat, "member"), `{"channel_post":{"chat":` + channelChat + `}}`, `{"edited_message":{"chat":` + privateChat + `}}`},
			[]model.TelegramChat{alex, {ID: "-100555", Name: "Alarme", Kind: "channel"}, ops}},
		{"inside a button press", []string{`{"callback_query":{"message":{"chat":` + groupChat + `}}}`}, []model.TelegramChat{ops}},
		{"removed from the group", []string{inMessage(groupChat), member(groupChat, "left")}, nil},
		{"blocked by the person", []string{inMessage(privateChat), member(privateChat, "kicked")}, nil},
		{"added again", []string{member(groupChat, "left"), member(groupChat, "member")}, []model.TelegramChat{ops}},
		{"odd updates", []string{`{"poll":{}}`, `{"message":{}}`, inMessage(`{"type":"private"}`), inMessage(`{"id":7,"type":"private"}`), inMessage(`{"id":8,"type":"group","title":"Zeile\neins"}`)},
			[]model.TelegramChat{{ID: "8", Name: "Zeile eins", Kind: "group"}, {ID: "7", Name: "Ohne Namen", Kind: "private"}}},
	} {
		t.Run(c.name, func(t *testing.T) {
			var updates []map[string]json.RawMessage
			if err := json.Unmarshal([]byte("["+strings.Join(c.updates, ",")+"]"), &updates); err != nil {
				t.Fatal(err)
			}
			if got := chatsFromUpdates(updates); len(got) != len(c.want) || len(got) > 0 && !reflect.DeepEqual(got, c.want) {
				t.Errorf("got %+v", got)
			}
		})
	}
}

func TestFindTelegramChats(t *testing.T) {
	e := &endpoint{script: []answer{{status: 200, body: `{"ok":true,"result":[{"message":{"chat":` + privateChat + `}}]}`}}}
	chats, err := Deps{HTTP: e}.findTelegramChats(botToken)
	if err != nil || len(chats) != 1 {
		t.Fatalf("got %+v, %v", chats, err)
	}
	// It must neither confirm updates nor change settings of the bot.
	if u, err := url.Parse(e.received[0].url); err != nil || u.Host != "api.telegram.org" || strings.Contains(u.RawQuery, "offset") || strings.Contains(u.RawQuery, "allowed_updates") {
		t.Errorf("asked %s", e.received[0].url)
	}

	for _, token := range []string{"", "abc", "../../evil", "123:short", botToken + "/x", botToken + "?a=1", "1:" + strings.Repeat("a", 30) + " "} {
		e := &endpoint{}
		if _, err := (Deps{HTTP: e}).findTelegramChats(token); !errors.Is(err, ErrInvalidToken) || len(e.received) != 0 {
			t.Errorf("%q: got %v, %d requests", token, err, len(e.received))
		}
	}

	for _, c := range []struct {
		answer answer
		want   string
	}{
		{answer{status: 401, body: `{"ok":false}`}, ""},
		{answer{status: 404, body: `{"ok":false}`}, ""},
		{answer{status: 409, body: `{"ok":false}`}, "von Hand"},
		{answer{status: 500, body: "kaputt"}, "Telegram"},
		{answer{status: 200, body: "kein json"}, "Telegram"},
		{answer{status: 200, body: `{"ok":true}`}, "Telegram"},
		{answer{err: syscall.ECONNREFUSED}, "Telegram"},
	} {
		_, err := Deps{HTTP: &endpoint{script: []answer{c.answer}}}.findTelegramChats(botToken)
		var delivery *DeliveryError
		switch {
		case c.want == "":
			if !errors.Is(err, ErrInvalidToken) {
				t.Errorf("%+v: got %v", c.answer, err)
			}
		case !errors.As(err, &delivery) || !strings.Contains(err.Error(), c.want) || strings.Contains(err.Error(), botToken):
			t.Errorf("%+v: got %v", c.answer, err)
		}
	}
}
