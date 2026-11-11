# PK95 Uptime: Spezifikation

Selbst gehostetes Monitoring für einen öffentlichen VPS. Oberfläche und Benachrichtigungen auf Deutsch, Code und Kommentare auf Englisch.

Der Vertrag zwischen Server und Oberfläche steht in `shared/api.ts`. Bei einem Widerspruch gilt diese Datei; Änderungen daran müssen beide Seiten nachziehen.

## Stack

- Node 26, TypeScript läuft direkt per Type Stripping (`node server/index.ts`), also nur löschbare Syntax (keine `enum`, keine Parameter Properties). Importe mit `.ts`-Endung.
- `node:sqlite` (keine nativen Abhängigkeiten), Hono mit `@hono/node-server`, Zod, Nodemailer.
- Oberfläche: Vite, React, TypeScript, `motion`. CSS als eigene Dateien mit Tokens, kein UI-Framework.
- Tests: `node --test`.
- Layout: `server/`, `web/`, `shared/`, `docs/`. Eine `package.json` im Wurzelverzeichnis. Build landet in `dist/web`.

## Konfiguration (Umgebungsvariablen)

`PORT` (3001), `PUBLIC_PORT` (leer = aus, siehe „Öffentlicher Port“), `HOST` (0.0.0.0), `DATA_DIR` (./data), `PUBLIC_URL` (für Push-URLs und Cookie-`Secure`; `https://…` setzt `Secure`), `TRUST_PROXY` (`1` wertet `X-Forwarded-For` aus, sonst nie), `RETENTION_DAYS` (30, Rohdaten), `TZ` (bestimmt Tagesgrenzen).

## Datenhaltung

SQLite im WAL-Modus unter `DATA_DIR`, Datei mit Rechten 600. Migrationen über `PRAGMA user_version`. Zeiten sind Epoch-Millisekunden.

- `monitors`: Einstellungen, Konfiguration als JSON, Laufzeitstatus (`status`, `status_since`, `consecutive_failures`, `last_*`, `cert_expires_at`, `last_cert_alert_days`), `push_token`, `group_name`.
- Gruppen: `monitors.group_name`, leer heißt ohne Gruppe, kommt mit Migration 2, vorhandene Monitore sind danach ohne Gruppe. Eine eigene Tabelle gibt es nicht: Eine Gruppe besteht, solange ein Monitor sie nutzt. Höchstens 60 Zeichen, gekürzt um Leerraum am Rand, keine Steuer- und Formatzeichen und nichts Unsichtbares (Joiner nur innerhalb eines Emoji), und nicht nur aus Zeichen, die nichts zeichnen. Ein neuer Name, der sich nur in der Schreibweise von einer vorhandenen Gruppe unterscheidet, übernimmt deren Schreibweise. Die Gruppe ist reine Verwaltung und erscheint nicht in `PublicStatusResponse`; die Statusseite führt je Eintrag ihre eigene öffentliche Gruppe.
- `heartbeats` (Index `monitor_id, at`): Rohdaten, älter als `RETENTION_DAYS` wird stündlich gelöscht.
- `status_pages` (Migration 3): `id`, `slug` (eindeutig, ohne Groß/Klein), `enabled`, `title`, `description`, `period` (`24h|7d|30d|90d`), `monitors` (JSON wie `StatusPageMonitorConfig[]`), `created_at`. Die eine Seite von vorher wird zur Seite `status` mit 90 Tagen; ihre Zeile in `settings` bleibt für ältere Versionen stehen.
- `daily_stats` (PK `monitor_id, day`): `up_checks`, `down_checks`, `latency_sum`, `latency_count`. Wird bei jedem Check per Upsert fortgeschrieben, bleibt 400 Tage und speist Uptime über 30 und 90 Tage sowie die Statusseite.
- `incidents`: Abgeschlossene Vorfälle bleiben 400 Tage ab ihrem Ende und werden dann stündlich gelöscht. Ein offener Vorfall bleibt immer.
- `channels`, `monitor_channels`, `users`, `sessions`, `settings`.
- Uptime = (up + warn) / (up + warn + down), auf zwei Stellen abgerundet: 100 erscheint nur, wenn nichts fehlgeschlagen ist. Fehlversuche innerhalb des Retry-Budgets (`pending`) zählen nicht.

## Checks

Jeder Checker ist `(config, timeoutMs) => Promise<CheckResult>` und wirft nie.

- **http**: `node:http`/`node:https` statt `fetch`, damit das Zertifikat lesbar ist (`socket.getPeerCertificate()`). Kein Keep-Alive. Redirects manuell, höchstens 5. Body höchstens 2 MB lesen. Akzeptierte Codes aus `acceptedStatus`. Stichwortsuche nur bei GET. Ablauf ≤ `certWarnDays` ergibt `warn`. Ungültiges Zertifikat ergibt `down`, außer bei `ignoreTlsErrors`.
- **tcp**: Verbindung aufbauen, Latenz messen, schließen.
- **ping**: `execFile` ohne Shell, `-c 1`, Timeout passend zur Plattform (Linux: Sekunden, macOS: Millisekunden). Host per Regex prüfen, darf nicht mit `-` beginnen. Latenz aus `time=`.
- **dns**: `dns.promises.Resolver`, optional eigener Resolver. Wert vergleichen, falls `expected` gesetzt.
- **certificate**: TLS-Handshake mit SNI, `rejectUnauthorized: false`, Ablaufdatum lesen. Abgelaufen oder ungültig für den Host oder nicht vertrauenswürdig ergibt `down`, mit klarer Meldung. Ablauf ≤ `warnDays` ergibt `warn`.
- **push**: Kein aktiver Check. `GET|POST /api/push/:token` mit optional `status=up|down`, `msg` (gekürzt auf 200 Zeichen), `ping`. Der Scheduler setzt `down`, wenn seit dem letzten Signal mehr als Intervall + `graceSeconds` vergangen ist. **Nach einem Serverstart** läuft die Frist erst ab Startzeitpunkt, sonst gäbe es nach jedem Neustart Fehlalarme. Token: 32 Zufallsbytes.

Meldungen in `message` sind deutsch und konkret („Statuscode 503, erwartet 200-299“, „Zeitüberschreitung nach 10 s“). Eingaben, die in Meldungen landen, werden gekürzt.

## Zustandslogik

Reine, testbare Funktion `nextState(current, result) → { state, events }`:

- Fehlschlag innerhalb des Budgets: Heartbeat `pending`, Status bleibt, `retrying` steigt, nächster Versuch nach `retryIntervalSeconds`.
- Fehlschläge > `retries`: `down`, Incident öffnen, Alarm.
- `down` → `up`/`warn`: Incident schließen, Erholungsmeldung mit Ausfalldauer.
- `pending` → `up`: **kein** Alarm. `pending` → `down`: Alarm.
- `up` → `warn`: Alarm (läuft ab). `warn` → `up`: Alarm (erneuert), aber nur, wenn das Ablaufdatum wirklich später liegt als zuvor. Sonst endet die Warnung still, etwa weil `warnDays` gesenkt wurde oder das Ziel kein Zertifikat mehr hat.
- Zusätzlicher Zertifikatsalarm beim Unterschreiten jeder Schwelle aus `warnDays, 14, 7, 3, 1` (nur Schwellen ≤ `warnDays`), jede nur einmal; Zurücksetzen, wenn das Ablaufdatum weiter in die Zukunft rückt.
- Pausieren: Check läuft nicht mehr, offener Incident wird geschlossen, keine Alarme. Fortsetzen: `pending`.
- Bearbeiten: Der Zertifikatszustand wird nur zurückgesetzt, wenn sich das Ziel des Zertifikats ändert (Host und Port, bei `http` aus der URL) oder der Typ. Ändert sich der Typ, zählt der Monitor als neu: `pending`, Frist und Signal von vorn, offener Incident wird still geschlossen, kein Alarm. Pausierte Monitore bleiben pausiert.

## Scheduler

Ein Timer pro Monitor, startet mit Zufallsversatz, damit nicht alle gleichzeitig feuern. Höchstens 20 Checks gleichzeitig, kein überlappender Check desselben Monitors. Ein Fehler in einem Monitor darf den Scheduler nie anhalten. Geänderte Einstellungen gelten sofort, gelöschte Monitore stoppen sofort, auch mitten in einem laufenden Check (Ergebnis verwerfen). Sauberes Herunterfahren bei SIGTERM und SIGINT: Timer stoppen, laufende Checks kurz abwarten, DB schließen.

## Benachrichtigungen

Ein Alarm geht an alle aktivierten Kanäle des Monitors. Zustellung läuft asynchron, darf den Check nicht blockieren, bis zu 3 Versuche mit Backoff. **Fehler werden nie verschluckt:** `lastError`, `lastErrorAt`, `lastSuccessAt` am Kanal setzen, damit die Oberfläche sie zeigt.

- **telegram**: `sendMessage`, `parse_mode: HTML`, Inhalte escapen.
- **discord**: Webhook, nur `https://discord.com/api/webhooks/…` oder `discordapp.com`, `allowed_mentions: { parse: [] }`.
- **slack**: Webhook, nur `https://hooks.slack.com/…`. Steuerzeichen `<>&` escapen.
- **email**: Nodemailer. Zeilenumbrüche in Betreff und Headern entfernen. `secure: false` heißt `requireTLS: true`.

Geheimnisse (`botToken`, `webhookUrl`, `password`) tauchen nie in GET-Antworten, Logs oder `lastError` auf. Fehlertexte vor dem Speichern bereinigen. Netzwerk- und Mailfehler stehen als kurzer deutscher Text in `lastError` („Telegram nicht erreichbar: Verbindung abgelehnt“), die rohe Meldung wird nicht übernommen.

Beispieltexte: „🔴 Website ist ausgefallen: Statuscode 503“, „🟢 Website ist wieder erreichbar, Ausfalldauer 12 Min.“, „🟠 Zertifikat von example.com läuft in 14 Tagen ab“.

## HTTP-API

Öffentlich:

- `GET /api/health`: `{ ok, schedulerRunning }`
- `GET /api/public/status/:slug`: `PublicStatusResponse` der Seite mit dieser Adresse, `GET /api/public/status` die erste öffentliche Seite. 30 s Cache im Server je Seite, `Cache-Control: public, max-age=30`. Nur Felder aus dem Typ. Unbekannt oder deaktiviert: beides gleich `{ enabled: false }`.
- `GET|POST /api/push/:token`
- `GET /api/auth/state`, `POST /api/auth/setup`, `POST /api/auth/login`

Mit Sitzung:

- `POST /api/auth/logout`, `POST /api/auth/password`
- `GET|POST /api/monitors`, `GET|PUT|DELETE /api/monitors/:id`
- `GET /api/monitors` liefert `MonitorListItem[]`: `MonitorSummary` plus `bars24h`, die Statusbalken der letzten 24 Stunden.
  - Es sind immer 48 Abschnitte (`StatusBar { at, end, up, warn, down }`) zu je 30 Minuten, ältester zuerst. Sie beginnen bei Vielfachen von 30 Minuten seit der Epoche. Der letzte Abschnitt enthält den Zeitpunkt der Anfrage und läuft noch.
  - Gezählt werden Checks mit `at <= t < end`, getrennt nach `up`, `warn` und `down`. `pending` zählt nicht.
  - Abschnitte ohne Checks, etwa vor dem Anlegen, in einer Pause oder bei einer Lücke, haben überall 0. Die Oberfläche zeichnet sie grau.
  - Alle Monitore kommen aus einer Abfrage (`GROUP BY monitor_id, bucket`). Die Balken stehen nur in der Liste, nicht in `GET /api/monitors/:id` und nicht in den SSE-Ereignissen `monitor`.
  - 30 Minuten statt einer Stunde: Bei 60 s Intervall liegen etwa 30 Checks in einem Abschnitt, und ein kurzer Ausfall bleibt sichtbar.
- `POST /api/monitors/test` (Route vor `:id` registrieren)
- `POST /api/monitors/groups/rename` mit `{ from, to }` (Route vor `:id` registrieren): benennt um, ein vorhandener Name führt die Gruppen zusammen, `to: ""` nimmt den Monitoren die Gruppe. `from: ""` wird abgelehnt, eine unbekannte Gruppe ergibt 404. Ändert nur die Gruppe, nicht den Laufzeitstatus. Je geändertem Monitor ein SSE-Ereignis `monitor`.
- `POST /api/monitors/:id/pause`, `/resume`, `/check-now`
- `GET /api/monitors/:id/history?range=1h|24h|7d|30d`: `HistoryPoint[]` mit `{ at, avgMs, minMs, maxMs, up, warn, down }`.
  - `up` zählt `warn` mit, wie vor dem Feld `warn`. Wer Gelb getrennt zeichnet, nimmt `up - warn` für Grün und `warn` für Gelb.
  - `pending` zählt nicht.
- `GET /api/monitors/:id/incidents?limit=50`: `Incident[]`
- `GET|POST /api/channels`, `PUT|DELETE /api/channels/:id`, `POST /api/channels/:id/test`
- `POST /api/channels/telegram/chats`: `TelegramChat[]`. Fragt `getUpdates` ohne `offset` und ohne `allowed_updates` ab, bestätigt also keine Updates und ändert nichts am Bot. Nimmt den eingegebenen Token oder den gespeicherten des Kanals.
- `GET|POST /api/status-pages`, `GET|PUT|DELETE /api/status-pages/:id`. Höchstens 50 Seiten. Die Adresse (`slug`) besteht aus Kleinbuchstaben, Ziffern und einzelnen Bindestrichen, höchstens 60 Zeichen, und ist eindeutig ohne Rücksicht auf Groß- und Kleinschreibung.
- `GET /api/events`: SSE

Validierung mit Zod. Fehler als `ApiError` mit deutschen Texten, `fields` für Formularfehler. Unbekannte Felder verwerfen.

## Öffentlicher Port

Mit `PUBLIC_PORT` (z. B. 3002) öffnet der Server einen zweiten Listener auf `HOST`, der nur die öffentlichen Statusseiten ausliefert. Er ist für einen Proxy auf eigener Domain gedacht, etwa `https://status.example.org/status/<slug>`. `PORT` bleibt für Verwaltung, API, Push und PK95 Core zuständig und muss nicht öffentlich sein. Gleiche Ports sind ein Startfehler.

- **Allow-Liste** (`server/public-port.ts`) vor der vollständigen App: Nur `GET` und `HEAD` auf diese Pfade erreichen die App. Alles andere beantwortet der Port mit `404 Nicht gefunden`, ohne die App zu berühren, auch mit gültiger Sitzung oder Core-Token. Eine später hinzugefügte Route bleibt so von selbst außen vor.
  - `/status`, `/status/<slug>` (Slug `[A-Za-z0-9-]{1,60}`, optional mit `/` am Ende): `index.html`
  - `/api/public/status`, `/api/public/status/<slug>`
  - `/favicon.svg`
  - Die Dateien unter `/assets/`, die der Einstieg und `src/public/PublicStatus.tsx` statisch importieren, laut `dist/web/.vite/manifest.json`, mit ihren CSS-Dateien. Den Admin-Chunk liefert der Port nicht aus. Fehlt das Manifest, liefert er keine Dateien und schreibt eine Warnung ins Log.
- **Gesperrt** sind damit unter anderem `/`, die Admin-Routen der Oberfläche, `/api/health`, `/api/auth/*`, `/api/monitors*`, `/api/channels*`, `/api/status-pages*`, `/api/events`, `/api/push/*` und `/core/*`. Pfade, die erst nach dem Auflösen von `..` oder `%2e` woandershin führen, prüft die Liste nach dem Parsen der URL, also auf demselben Pfad, den Hono routet.
- `TRUST_PROXY` und `PUBLIC_URL` braucht der öffentliche Port nicht. Er wertet keine Client-Adresse aus, setzt keine Cookies, nimmt keine mutierenden Anfragen an, und die Seite lädt alles über relative Pfade. Beide gelten weiter nur für `PORT`: `PUBLIC_URL` ist die Basis der Push-URLs und darf deshalb nicht auf die Statusdomain zeigen, denn dort antwortet `/api/push/*` mit 404.
- Die Basis-URL der Statusseiten kennt Uptime nicht und braucht sie nicht. Wer die Links baut, etwa PK95 Core, nimmt seine eigene Domain und die `slug` der freigegebenen Seiten aus `GET /api/status-pages`.

## Sicherheit

Der Server steht öffentlich im Internet.

- **Ersteinrichtung:** Ohne Admin erzeugt der Server beim Start einen Einmal-Token und schreibt ihn ins Log. `POST /api/auth/setup` verlangt ihn (Vergleich in konstanter Zeit), damit niemand eine frische Instanz übernehmen kann. Nach der Einrichtung ist die Route dauerhaft gesperrt.
- **Passwörter:** `crypto.scrypt` mit Salt, asynchron, Mindestlänge 10. Vergleich in konstanter Zeit, auch bei unbekanntem Benutzer (Dummy-Hash), damit Benutzernamen nicht erratbar sind.
- **Sitzungen:** Cookie `uptime_session`, 32 Zufallsbytes, in der DB nur als SHA-256. `HttpOnly`, `SameSite=Strict`, `Secure` bei HTTPS, `Path=/`, 30 Tage gleitend. Passwortwechsel beendet alle anderen Sitzungen.
- **Rate-Limit:** Login, Setup und Passwortwechsel: 5 Fehlversuche je IP in 15 Min., IPv6 gebündelt je /64-Netz. Es gibt bewusst keine globale Obergrenze für Fehlversuche: Wer genug Adressen hat, könnte sie füllen und damit auch die richtige Anmeldung aussperren. Push: 60 Anfragen je Token pro Minute. Speicher begrenzen.
- **CPU-Schutz:** Jeder `scrypt`-Lauf für eine Anfrage geht durch ein Semaphor: höchstens 2 gleichzeitig, höchstens 16 in einer FIFO-Warteschlange. Ist sie voll, verdrängt beim Login eine Anfrage aus einem Netz (IPv4 /16, IPv6 /32), das länger nicht bedient wurde, die wartende Anfrage aus dem zuletzt bedienten Netz. Wer gerade flutet, wird ständig bedient und verliert deshalb seinen Platz an jeden, der es nicht wurde: Eine richtige Anmeldung aus einem anderen Netz kommt durch, sobald ein Platz frei ist. Ohne Platz antwortet der Server sofort mit 429 und `Retry-After`, ohne dass das einen Fehlversuch kostet. Speicher und CPU bleiben begrenzt (Warteschlange und Netzliste haben feste Obergrenzen). Grenzen: Bringt ein Angreifer so schnell immer neue, noch nie bediente Netze, wie der Server arbeitet, oder sitzt er im selben Netz wie der Admin, hängt die Chance wieder vom Anteil am Verkehr ab. Bestehende Sitzungen sind davon nicht betroffen. Die Zahl der Rateversuche ist nur noch durch diese Rechenleistung und die Zahl der Adressen des Angreifers begrenzt, deshalb die Mindestlänge des Passworts.
- **CSRF:** Mutierende `/api`-Routen außer Push verlangen `Content-Type: application/json` und, falls `Origin` vorhanden, dass er zu `PUBLIC_URL` oder zum `Host` passt.
- **Header:** CSP (`default-src 'self'`, `style-src 'self' 'unsafe-inline'`, falls Motion es braucht; kein `unsafe-eval`), `X-Content-Type-Options`, `Referrer-Policy: same-origin`, `frame-ancestors 'none'`.
- **Statusseite:** Nur explizit freigegebene Monitore, nur die Felder aus `PublicStatusResponse`. Keine internen IDs. Das ist in einem Test abzusichern.
- **Monitore** zeigen absichtlich auf beliebige Ziele, das ist nur mit Admin-Sitzung möglich. Ping nie über eine Shell.
- **Live-Stream:** Abmelden und Passwortwechsel beenden offene SSE-Verbindungen der betroffenen Sitzungen sofort, nicht erst beim nächsten Keepalive.
- Body-Limit 256 KB. Nichts Sensibles in Logs. Eine fehlgeschlagene Anmeldung wird mit der Adresse protokolliert, die für das Rate-Limit zählt, nie mit Benutzername oder Passwort.

## Oberfläche

Sprache Deutsch. Lies vor der Arbeit den Skill `apple-design` und vor dem Diagramm den Skill `dataviz`.

Routen (History API): `/` Monitore, `/monitors/:id`, `/channels` („Mitteilungen“), `/status-pages` („Statusseiten“) und `/status-pages/:id`, `/settings` („Konto“), `/status/:slug` öffentliche Seite ohne Login, `/status` die erste öffentliche Seite. Dazu Anmeldung und Ersteinrichtung.

**Grundsätze**

- Systemschrift. `rem`/`em` für Größen. Tracking je nach Größe: große Titel `-0.02em`, enger Zeilenabstand; Fließtext normal.
- Semantische Tokens in `:root`, Hell und Dunkel folgen dem System. Akzent Blau, Status Grün/Orange/Rot; in Text die dunkleren, kontrastreichen Varianten. **Status nie nur über Farbe:** immer Symbol oder Text dazu.
- Materialien: Sidebar und Leisten mit `backdrop-filter` über scrollendem Inhalt, Übergang am Rand statt harter Linie. Nie heller Glas-Layer auf hellem Glas.
- Bewegung: Federn aus `motion`. Standard kritisch gedämpft (`bounce: 0`, 0.3 bis 0.4 s). Bounce nur nach einer Wischgeste. Nur `transform` und `opacity` animieren. Keine Eingabesperre während Übergängen.
- Rückmeldung beim Drücken: `:active` mit `scale(0.97)`, sofort.
- Eingabehilfen: `prefers-reduced-motion` (Überblenden statt Bewegung), `prefers-reduced-transparency` (massive Flächen), `prefers-contrast: more`. Sichtbarer Fokus, volle Tastaturbedienung, ARIA-Rollen, Live-Region für Statuswechsel.

**Monitore**

- Desktop: Split View. Sidebar mit Gesamtzustand („Alles in Betrieb“ / „2 Ausfälle“), Suche, Liste mit Statussymbol, Name und Statusbalken der letzten 12 Prüfungen (grün, orange, rot). Ausfälle stehen oben. Rechts die Details.
- Gruppen: Hat kein Monitor eine Gruppe, bleibt die Liste flach und ohne Überschriften. Sonst ein Abschnitt je Gruppe, alphabetisch nach deutscher Sortierung, „Ohne Gruppe“ zuletzt. Die Reihenfolge der Abschnitte hängt nie vom Status ab, innerhalb eines Abschnitts stehen Ausfälle oben. Die Kopfzeile ist ein Knopf mit `aria-expanded`, Chevron, Name und Anzahl. Ausfälle und Warnungen stehen dort mit Symbol und Zahl („1 Ausfall“), auch eingeklappt: Eine eingeklappte Gruppe verbirgt nie einen Ausfall.
- Einklappen merkt sich der Browser je Gruppe in `localStorage` und funktioniert auch ohne Speicher. Die Gruppe des ausgewählten Monitors öffnet sich von selbst, ohne dass das die gemerkte Wahl ändert. Die Suche findet auch den Gruppennamen; solange sie läuft, sind alle Abschnitte offen und die gemerkte Wahl bleibt unberührt.
- Bewegung der Abschnitte: Die folgenden Abschnitte gleiten per Layout-Feder (nur `transform`), die Zeilen des Abschnitts blenden über `opacity`. Unterbrechbar, ohne Eingabesperre. Bei `prefers-reduced-motion` keine Bewegung, nur Überblenden beim Öffnen.
- Tastatur: Die Liste ist ein Tab-Stopp, die Pfeiltasten laufen über Kopfzeilen und sichtbare Zeilen, Eingabe oder Leertaste schalten eine Kopfzeile um. Wird der Abschnitt der fokussierten Zeile eingeklappt, geht der Fokus auf die Kopfzeile. Tab führt von einer fokussierten Kopfzeile zu ihrem Umbenennen-Knopf. Links und Rechts wie in einer nativen Seitenleiste: Auf einer Kopfzeile klappt Links ein, auf einer eingeklappten geht es zur Kopfzeile darüber, Rechts klappt aus. Links auf einer Zeile geht zu ihrer Kopfzeile.
- Kopfzeile und Zeilen teilen sich die Spalten: Der Chevron steht in der Spalte der Statussymbole, der Name der Gruppe auf den Namen der Monitore. Liegt die Auswahl in einem eingeklappten Abschnitt, trägt seine Kopfzeile einen schwächeren Auswahlton und `aria-current`.
- Umbenennen über einen kleinen Knopf in der Kopfzeile, sichtbar bei Hover und Tastaturfokus, auf Touch immer. Kleiner Dialog mit Fehler am Feld und Hinweis, wenn der Name eine vorhandene Gruppe trifft. Der Knopf sagt, was geschieht: „Umbenennen“, „Zusammenführen“ oder bei leerem Namen „Gruppe auflösen“. Nach dem Sichern liegt der Fokus auf der neuen Kopfzeile. Für „Ohne Gruppe“ gibt es ihn nicht.
- Mobil: Navigationsstapel, untere Tab-Leiste in Glas. Detail schiebt von rechts rein, geht auf demselben Weg zurück.
- Details: großer Titel, darunter Gruppe und Ziel („HomeLab · 192.168.1.1“), Statuskapsel mit Dauer („Seit 3 Tagen in Betrieb“), Statusbalken der letzten 60 Prüfungen (mobil 30) mit Tooltip pro Prüfung, Kennzahlen (Antwortzeit, Uptime 24 h / 7 T / 30 T / 90 T, bei Bedarf Zertifikat), Antwortzeit-Diagramm mit Segmented Control, dessen Pille per Feder gleitet, Vorfallliste. Aktionen: Bearbeiten, Pausieren, Jetzt prüfen, Löschen.
- Bei Push: Heartbeat-URL mit Kopieren und `curl`-Beispiel.
- Neuer Monitor und Bearbeiten als Sheet: mobil von unten mit Griff, 1:1-Ziehen, Rubberband, Geschwindigkeitsübergabe, Momentum-Projektion beim Schließen (Formeln im Skill). Desktop als Dialog, vom auslösenden Knopf ausgehend, mit Scrim.
- Formular: Typ wählen, nur die relevanten Felder zeigen, gängige Werte vorbelegen, Erweitertes eingeklappt. Feld „Gruppe“ im Hauptteil: freier Text, vorhandene Gruppen als antippbare Vorschläge darunter, bei einem neuen Monitor immer leer. Fehler direkt am Feld. „Testen“ zeigt das Ergebnis inline.
- Löschen fragt nach, weil der Verlauf verloren geht. Pausieren nicht.

**Mitteilungen**: Kanäle als gruppierte Liste, mit Zustand („Zuletzt zugestellt vor 2 Std.“ oder sichtbarer Fehlertext), Testknopf, Formular je Typ mit kurzer Anleitung. Gesetzte Geheimnisse als „Gespeichert“ mit Ersetzen.

**Statusseiten (Verwaltung)**: Liste aller Seiten mit Adresse, Zeitraum, Zahl der Dienste und Zustand; „+“ legt eine ausgeschaltete Seite an. Je Seite: Ein/Aus, Titel, Adresse, Beschreibung, Zeitraum (24 Std. mit Stundenbalken, 7 Tage mit Sechs-Stunden-Balken, 30 oder 90 Tage mit Tagesbalken), Monitore auswählen, mit öffentlichem Namen und Gruppe, sortieren. Beim Hinzufügen ist die öffentliche Gruppe mit der des Monitors vorbelegt und bleibt änderbar; öffentlich wird sie erst mit dem Sichern. Hinweis, dass der öffentliche Name das Ziel nicht verraten sollte. Link zur Seite, Löschen. Es gibt einen Entwurf zur Zeit: Wer mit ungesicherten Änderungen eine andere Seite öffnet, wird gefragt.

**Öffentliche Statusseite** (`/status/:slug`): zentriert, ruhig. Großer Gesamtzustand, Gruppen, je Dienst die Balken des gewählten Zeitraums mit Tooltip (auch per Tastatur und Tippen), Uptime-Prozent, darunter jüngste Vorfälle. Lädt alle 60 s neu. Bei `enabled: false` freundlicher Hinweis. Eigener kleiner Code-Pfad (`React.lazy`), lädt nicht den Admin-Code.

**Zustände**: Lade-Skelette statt Spinner, Leerzustand mit klarer nächster Aktion, Fehler mit Erneut-Versuch. Bei getrennter SSE-Verbindung ein dezenter Hinweis „Verbindung unterbrochen, Daten evtl. veraltet“ und automatischer Neuaufbau mit anschließendem Nachladen. Zeiten als deutsche Relativangaben, per Tooltip absolut.

**Bewusst nicht in Version 1**: mehrere Benutzer, Wartungsfenster, Tags, Fremd-Importe.

## Auslieferung

`Dockerfile` (mehrstufig, Node 26 slim, `iputils-ping`, läuft als Nicht-root, `HEALTHCHECK` auf `/api/health` über `PORT`, `EXPOSE 3001 3002`), `docker-compose.yml` (App plus Caddy für automatisches HTTPS, benanntes Volume, `cap_add: NET_RAW`, nur Caddy veröffentlicht Ports), `Caddyfile` mit `{$DOMAIN}`, `.env.example`, `.dockerignore`.

Ohne Docker, hinter einem vorhandenen Reverse Proxy: `deploy/deploy.sh` überträgt den aktuellen Commit per SSH, `deploy/remote-install.sh` baut auf dem Server, tauscht die Version und stellt bei fehlgeschlagener Gesundheitsprüfung die vorige wieder her. Dazu `deploy/uptime.service` (gehärteter systemd-Dienst, Ping über ICMP-Datagramm-Sockets) und `deploy/uptime.env.example`. Node liegt getrennt in `/opt/uptime-node`.

`README.md` auf Deutsch: Installation auf dem VPS Schritt für Schritt, DNS, Setup-Token aus dem Log, Update, Backup der Daten, Ping-Rechte, Hinweis auf eine externe Überwachung des Monitors selbst, da er seinen eigenen Ausfall nicht melden kann.
