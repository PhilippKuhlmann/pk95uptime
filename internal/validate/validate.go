// Package validate checks the bodies of API requests. Every message is German and belongs to the path
// of a field ("config.url"); the interface shows it there. The rules and texts are the ones of the
// zod schemas of versions up to 1.8.
package validate

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"strconv"
	"unicode/utf8"

	"pk95uptime/internal/js"
)

// Fields maps the path of a field to its message. The first message of a path wins.
type Fields map[string]string

func (f Fields) add(path, message string) {
	if path == "" {
		path = "_"
	}
	if _, taken := f[path]; !taken {
		f[path] = message
	}
}

// Decode reads exactly one JSON value.
func Decode(raw []byte) (any, error) {
	d := json.NewDecoder(bytes.NewReader(bytes.TrimPrefix(raw, []byte("\xef\xbb\xbf"))))
	d.UseNumber()
	var value any
	if err := d.Decode(&value); err != nil {
		return nil, err
	}
	if _, err := d.Token(); !errors.Is(err, io.EOF) {
		return nil, errors.New("more than one JSON value")
	}
	return value, nil
}

// missing stands for a key that is not there, which is something else than null.
type missing struct{}

func typeName(value any) string {
	switch value.(type) {
	case missing:
		return "undefined"
	case nil:
		return "null"
	case json.Number:
		return "Zahl"
	case bool:
		return "boolean"
	case string:
		return "string"
	case []any:
		return "Array"
	}
	return "object"
}

func wrongType(expected string, value any) string {
	return "Ungültige Eingabe: erwartet " + expected + ", erhalten " + typeName(value)
}

// object reads the fields of one JSON object. Unknown keys are ignored.
type object struct {
	fields Fields
	path   string
	values map[string]any
}

func root(value any, fields Fields) (object, bool) { return newObject(value, fields, "") }

func newObject(value any, fields Fields, path string) (object, bool) {
	values, ok := value.(map[string]any)
	if !ok {
		fields.add(path, wrongType("object", value))
	}
	return object{fields, path, values}, ok
}

func (o object) at(key string) string {
	if o.path == "" {
		return key
	}
	return o.path + "." + key
}

func (o object) get(key string) any {
	if value, ok := o.values[key]; ok {
		return value
	}
	return missing{}
}

// rule changes or checks a text. An empty message means it is fine. Lengths count code points.
type rule func(text string) (changed, message string)

func trim(text string) (string, string) { return js.Trim(text), "" }

func check(valid func(string) bool, message string) rule {
	return func(text string) (string, string) {
		if valid(text) {
			return text, ""
		}
		return text, message
	}
}

func atLeast(n int, message string) rule {
	return check(func(text string) bool { return utf8.RuneCountInString(text) >= n }, message)
}

func atMost(n int, message string) rule {
	return check(func(text string) bool { return utf8.RuneCountInString(text) <= n }, message)
}

func maxChars(n int) rule { return atMost(n, fmt.Sprintf("Höchstens %d Zeichen", n)) }

// ifSet skips a rule for an empty text, which stands for "not set".
func ifSet(r rule) rule {
	return func(text string) (string, string) {
		if text == "" {
			return text, ""
		}
		return r(text)
	}
}

func applyText(fields Fields, path string, value any, typeMessage string, rules []rule) string {
	text, ok := value.(string)
	if !ok {
		if typeMessage == "" {
			typeMessage = wrongType("string", value)
		}
		fields.add(path, typeMessage)
		return ""
	}
	for _, r := range rules {
		var message string
		if text, message = r(text); message != "" {
			fields.add(path, message)
			return ""
		}
	}
	return text
}

// text reads a required text. typeMessage replaces the standard one when not empty.
func (o object) text(key, typeMessage string, rules ...rule) string {
	return applyText(o.fields, o.at(key), o.get(key), typeMessage, rules)
}

// optional reads a text that may be left out. The interface sends "" for an empty input, which means
// the same.
func (o object) optional(key string, rules ...rule) string {
	if o.get(key) == (missing{}) {
		return ""
	}
	return o.text(key, "", rules...)
}

func (o object) flag(key string) bool {
	value := o.get(key)
	flag, ok := value.(bool)
	if !ok {
		o.fields.add(o.at(key), wrongType("boolean", value))
	}
	return flag
}

// optionalFlag is nil when the field was left out.
func (o object) optionalFlag(key string) *bool {
	if o.get(key) == (missing{}) {
		return nil
	}
	flag := o.flag(key)
	return &flag
}

// number reads a whole number between low and high.
func (o object) number(key string, low, high int64, messages numberMessages) int64 {
	path := o.at(key)
	literal, ok := o.get(key).(json.Number)
	value, err := strconv.ParseFloat(literal.String(), 64)
	switch {
	case !ok, err != nil, math.IsInf(value, 0):
		o.fields.add(path, messages.kind)
	case !js.IsInteger(value) || math.Abs(value) > 1<<53-1:
		o.fields.add(path, messages.whole)
	case value < float64(low):
		o.fields.add(path, messages.low)
	case value > float64(high):
		o.fields.add(path, messages.high)
	default:
		return int64(value)
	}
	return 0
}

type numberMessages struct{ kind, whole, low, high string }

func sameMessage(text string) numberMessages { return numberMessages{text, text, text, text} }

func (o object) choice(key, message string, choices ...string) string {
	value, _ := o.get(key).(string)
	for _, choice := range choices {
		if value == choice {
			return value
		}
	}
	o.fields.add(o.at(key), message)
	return ""
}

// list reads an array and calls each for its elements.
func (o object) list(key string, limit int, each func(path string, value any)) {
	path := o.at(key)
	value := o.get(key)
	list, ok := value.([]any)
	if !ok {
		o.fields.add(path, wrongType("Array", value))
		return
	}
	if len(list) > limit {
		o.fields.add(path, fmt.Sprintf("Zu groß: erwartet, dass array <=%d Elemente hat", limit))
		return
	}
	for i, element := range list {
		each(fmt.Sprintf("%s.%d", path, i), element)
	}
}

// union reads an object whose fields depend on its "type".
func (o object) union(key, message string, kinds ...string) (object, string) {
	path := o.at(key)
	values, ok := o.get(key).(map[string]any)
	if !ok {
		o.fields.add(path, message)
		return object{}, ""
	}
	inner := object{o.fields, path, values}
	return inner, inner.choice("type", message, kinds...)
}
