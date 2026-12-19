# PK95 Uptime: Entwicklung

Die Spezifikation steht in [SPEC.md](SPEC.md), der Vertrag zwischen Server und Oberfläche in `shared/api.ts`.

## Lokal starten

Voraussetzung sind Go ab 1.26 für den Server und Node.js 26 für die Oberfläche.

```sh
npm install
DATA_DIR=./data go run .      # Server auf Port 3001, Setup-Token im Log
npm run dev:web               # Oberfläche auf Port 5173, leitet /api an Port 3001 weiter
npm test && npm run typecheck # Oberfläche
npm run build                 # Oberfläche nach dist/web, dazu dist/web/.vite/manifest.json
CGO_ENABLED=0 go build .      # das Programm pk95uptime, mit der Oberfläche aus dist/web
```

Ohne `npm run build` läuft der Server auch, dann nur mit der API.

## Aufbau

`main.go` startet das Programm, alles andere liegt in `internal/`:

| Paket | Aufgabe |
|---|---|
| `app` | setzt alles zusammen |
| `httpapi` | Routen, Schutz vor allen Routen, Live-Ereignisse, Oberfläche, öffentlicher Port |
| `validate`, `model` | Eingaben prüfen, Formen der API (Gegenstück zu `shared/api.ts`) |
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
internal/compare/compare.sh           # Vergleich mit 1.8.0, braucht auch Node.js 26
scripts/smoke-image.sh IMAGE          # fertiges Image, braucht Docker
```

Der Vergleich schickt dieselben Anfragen an diese Version und an 1.8.0, die letzte Version mit Node.js, jeweils mit einer
Kopie derselben Beispiel-Datenbank, und vergleicht Status und JSON. Er prüft auch den Weg zurück auf 1.8.0. Sobald sich
die API absichtlich ändert, entfällt er zusammen mit dem Job `compare` in `.github/workflows/image.yml`.

Mit `PUBLIC_PORT=3002` läuft zusätzlich der Port nur für die Statusseiten. Er liefert die Dateien der Oberfläche nur aus,
wenn `npm run build` vor dem Start das Manifest erzeugt hat.

## Oberfläche und UI-Kit

Die Oberfläche trägt das Design von PK95 Core. Theme, Schriften, Symbole und Logo stammen aus dem UI-Kit von Core und
liegen unverändert in `web/src/ui-kit/` und `web/public/ui/`; woher genau, steht in
[web/src/ui-kit/README.md](../web/src/ui-kit/README.md). Die Bausteine des Kits sind in `web/src/kit/` als
React-Komponenten nachgebaut, mit denselben Klassen. Tailwind 4 sucht die Klassen in `web/src/` zusammen, eigene
CSS-Dateien gibt es nicht. Für ein neues Kit die Dateien aus dem neuen Core-Tag kopieren und die Vorlagen mit
`web/src/kit/` vergleichen.

## Releases

Core zieht das Tag `latest` und zeigt die Version aus `/core/manifest` und `/core/health` an. `latest` entsteht nur aus
einem Release-Tag:

```sh
git tag v1.2.3 && git push origin v1.2.3
```

Der Workflow baut daraus `latest`, `1.2.3`, `1.2` und `sha-…`. Die Version steht im Image als `APP_VERSION` und im Label
`org.opencontainers.image.version`. Ein Push auf `main` erzeugt nur `main` und `sha-…`. Diese Builds melden die
letzte Release-Version. Vor dem ersten Release ist das die Version aus `package.json`. Ohne `APP_VERSION`, etwa lokal,
gilt ebenfalls die Version aus `package.json`.
