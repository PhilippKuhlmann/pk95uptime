# PK95 Uptime: Entwicklung

Die Spezifikation steht in [SPEC.md](SPEC.md), die Formen der API in `internal/model`.

## Lokal starten

Voraussetzung ist Go ab 1.26. Die Oberfläche ist Teil des Programms (`internal/web`), es gibt keinen eigenen Build.

```sh
DATA_DIR=./data go run .      # Server auf Port 3001, Setup-Token im Log
CGO_ENABLED=0 go build .      # das Programm pk95uptime
```

Vorlagen, Skript und Stil werden beim Bauen eingebettet: nach einer Änderung daran das Programm neu starten.

## Aufbau

`main.go` startet das Programm, alles andere liegt in `internal/`:

| Paket | Aufgabe |
|---|---|
| `app` | setzt alles zusammen |
| `httpapi` | Routen, Schutz vor allen Routen, Live-Ereignisse, öffentlicher Port |
| `web` | die Oberfläche: Seiten aus Go-Vorlagen, Daten aus der eigenen API im selben Prozess |
| `validate`, `model` | Eingaben prüfen, Formen der API |
| `store`, `monitors`, `channels`, `statuspage` | Datenbank mit Migrationen und die Tabellen |
| `scheduler`, `checks`, `state`, `retention` | Zeitplan, Prüfungen, Zustandswechsel, Aufräumen |
| `notify`, `core` | Nachrichten an Kanäle, Ereignisse an PK95 Core |
| `auth`, `passkeys`, `ratelimit` | Anmeldung, Sitzungen, Sperren |
| `demo` | Demo-Modus |
| `loop` | die eine Sperre, siehe unten |
| `js`, `weburl`, `format` | Text, Zahlen und Adressen so wie im Browser |

**Eine Sperre:** Alle Dienste gehören dem, der die Sperre aus `internal/loop` hält. Wer auf etwas wartet, also auf das
Netz, eine Prüfung oder eine Passwortprüfung, gibt sie mit `Await` so lange ab. Zwischen zwei `Await` kann sich deshalb
nichts ändern, danach muss man neu nachsehen.

## Tests

```sh
go vet ./... && go test -race ./...
internal/compare/compare.sh           # Vergleich der API mit 1.8.0, braucht Node.js 26 für 1.8.0
scripts/smoke-image.sh IMAGE          # fertiges Image, braucht Docker
```

Der Vergleich schickt dieselben Anfragen an diese Version und an 1.8.0, die letzte Version mit Node.js, jeweils mit einer
Kopie derselben Beispiel-Datenbank, und vergleicht Status und JSON der API. Er prüft auch den Weg zurück auf 1.8.0. Die
Oberfläche vergleicht er seit 1.12 nicht mehr, sie ist eine andere. Sobald sich die API absichtlich ändert, entfällt er
zusammen mit dem Job `compare` in `.github/workflows/image.yml`.

Mit `PUBLIC_PORT=3002` läuft zusätzlich der Port nur für die Statusseiten.

## Oberfläche und PK95 Design

Die Oberfläche nutzt das Paket von PK95 Design (`~/code/pk95design/ui`), unverändert kopiert nach `internal/web/ui`,
nur ohne Logos und Zeichnungen anderer Apps. Eine neue Fassung:

```sh
rsync -a --delete ~/code/pk95design/ui/ internal/web/ui/ && find internal/web/ui/logos internal/web/ui/plans -type f ! -name 'uptime*' -delete
```

Die Seiten entstehen in Go (`internal/web/templates`) aus den Antworten der API, ihre Aktionen ruft
`internal/web/static/uptime.js` mit dem CSRF-Token im Browser auf. Das Verhalten der Bausteine (Dialoge, Tabellen,
Diagramme, Auswahllisten, Verbindungshinweis) bringt `pk95-ui.js` mit. Eigenes CSS steht nur in `static/uptime.css`,
Farben nur über `var(--pk-…)`; der Test `TestNoOldKit` achtet darauf.

## Releases

Core zieht das Tag `latest` und zeigt die Version aus `/core/manifest` und `/core/health` an. `latest` entsteht nur aus
einem Release-Tag:

```sh
git tag v1.2.3 && git push origin v1.2.3
```

Der Workflow baut daraus `latest`, `1.2.3`, `1.2` und `sha-…`. Die Version steht im Image als `APP_VERSION` und im Label
`org.opencontainers.image.version`. Ein Push auf `main` erzeugt nur `main` und `sha-…`. Diese Builds melden die
letzte Release-Version. Vor dem ersten Release ist das `release` in `main.go`. Ohne `APP_VERSION`, etwa lokal, gilt
ebenfalls `release` aus `main.go`.
