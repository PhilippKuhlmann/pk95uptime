# PK95 Uptime: Spezifikation

Selbst gehostetes Monitoring für einen öffentlichen VPS. Oberfläche und Benachrichtigungen auf Deutsch, Code und Kommentare auf Englisch.

Der Vertrag zwischen Server und Oberfläche steht in `shared/api.ts`. Bei einem Widerspruch gilt diese Datei; Änderungen daran müssen beide Seiten nachziehen.

## Stack

- Server in Go, ein einzelnes Programm ohne cgo, das die gebaute Oberfläche enthält (`embed`). Routen, Eingabeprüfung und SMTP sind eigener Code auf der Standardbibliothek.
- `modernc.org/sqlite` für die Datenbank, `go-webauthn` für Passkeys.
- Oberfläche: Vite, React, TypeScript, Tailwind 4 mit dem UI-Kit von PK95 Core.
- Tests: `go test`, für die Oberfläche `node --test`.
- Layout: `main.go`, `internal/`, `web/`, `shared/`, `docs/`. Die `package.json` im Wurzelverzeichnis gehört zur Oberfläche und nennt die Version. Build landet in `dist/web`.

## Konfiguration (Umgebungsvariablen)

`PORT` (3001), `PUBLIC_PORT` (leer = aus, siehe „Öffentlicher Port“), `HOST` (0.0.0.0), `DATA_DIR` (./data), `PUBLIC_URL` (für Push-URLs und Cookie-`Secure`; `https://…` setzt `Secure`), `PK95_UI_URL` (Adresse der eigenständigen Oberfläche mit `https://`; schaltet Passkeys ein, Relying Party ist ihr Host, erwarteter Origin ihr Origin; leer oder `http://` = keine Passkeys, kein Rückgriff auf `PUBLIC_URL`), `TRUST_PROXY` (`1` wertet `X-Forwarded-For` aus, sonst nie), `RETENTION_DAYS` (30, Rohdaten), `TZ` (bestimmt Tagesgrenzen), `PK95_DEMO` (`1`/`true`/`yes`/`on`, siehe „Demo-Modus“; unter Core ohne Wirkung).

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

Jeder Checker bekommt Konfiguration und Zeitlimit und liefert immer ein `CheckResult`, nie einen Fehler.

- **http**: Kein Keep-Alive. Redirects manuell, höchstens 5. Body höchstens 2 MB lesen. Akzeptierte Codes aus `acceptedStatus`. Stichwortsuche nur bei GET. Ablauf ≤ `certWarnDays` ergibt `warn`. Ungültiges Zertifikat ergibt `down`, außer bei `ignoreTlsErrors`.
- **tcp**: Verbindung aufbauen, Latenz messen, schließen.
- **ping**: Aufruf ohne Shell, `-c 1`, Timeout passend zur Plattform (Linux: Sekunden, macOS: Millisekunden). Host per Regex prüfen, darf nicht mit `-` beginnen. Latenz aus `time=`.
- **dns**: Anfrage direkt an den Resolver, optional ein eigener. Jeder Server wird zweimal gefragt (ein einzelner dreimal), jeder Versuch wartet nur seinen Anteil des Zeitlimits: Ein stiller Server oder ein verlorenes Paket kostet nicht die ganze Zeit. Wert vergleichen, falls `expected` gesetzt.
- **certificate**: TLS-Handshake mit SNI, der auch bei ungültigem Zertifikat weitergeht, Ablaufdatum lesen. Abgelaufen oder ungültig für den Host oder nicht vertrauenswürdig ergibt `down`, mit klarer Meldung. Ablauf ≤ `warnDays` ergibt `warn`.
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

Ein Alarm geht an alle aktivierten Kanäle des Monitors. Zustellung läuft asynchron und darf den Check nicht blockieren. Jede Nachricht wird vor dem ersten Versuch in der Datenbank gespeichert (Tabelle `outbox`) und übersteht so einen Neustart. Jeder Kanal arbeitet seine Nachrichten der Reihe nach ab, damit „wieder erreichbar“ nie vor „ausgefallen“ ankommt. Wiederholt wird mit wachsenden Pausen (2 s, 8 s, 30 s, 2, 5, 15 und 30 Min., dann stündlich) bis 24 Stunden nach dem Ereignis. Eine endgültige Absage (z. B. falsches Token) beendet die Zustellung sofort. Wer einen Kanal speichert, löst den nächsten Versuch sofort aus; ein abgeschalteter oder gelöschter Kanal verwirft seine Nachrichten. Kommt eine Nachricht verspätet an, nennt sie den Zeitpunkt des Ereignisses; ist der gemeldete Ausfall inzwischen vorbei, sagt sie das. Gespeichert werden nur Monitorname und Alarm, keine Zugangsdaten: Jeder Versuch nimmt die aktuellen Einstellungen des Kanals. Lässt sich das Ergebnis einer Prüfung nicht speichern (volle Platte), rechnet der Zeitplan mit einer Kopie des Zustands im Speicher weiter: Der Alarm geht einmal raus, nicht bei jeder Prüfung, und eine Nachricht, die nicht gespeichert werden kann, wird aus dem Speicher gesendet. Nimmt der Mailserver einen Teil der Empfänger nicht an, gilt die Nachricht als gesendet, der Kanal zeigt die abgelehnten Adressen. **Fehler werden nie verschluckt:** `lastError`, `lastErrorAt`, `lastSuccessAt` am Kanal setzen, damit die Oberfläche sie zeigt.

- **telegram**: `sendMessage`, `parse_mode: HTML`, Inhalte escapen.
- **discord**: Webhook, nur `https://discord.com/api/webhooks/…` oder `discordapp.com`, `allowed_mentions: { parse: [] }`.
- **slack**: Webhook, nur `https://hooks.slack.com/…`. Steuerzeichen `<>&` escapen.
- **email**: SMTP. Zeilenumbrüche in Betreff und Headern entfernen. `secure: false` heißt, dass STARTTLS Pflicht ist.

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
- `GET /api/monitors` liefert `MonitorListItem[]`: `MonitorSummary` plus `bars24h`, die Statusbalken der letzten 24 Stunden. Balken und Verfügbarkeit 24 h kommen aus laufenden Summen je halbe Stunde (Tabelle `status_buckets`), die jede Prüfung fortschreibt und jeder Start aus den Heartbeats neu zählt; nur die angebrochene halbe Stunde am Anfang des Tages wird aus den Heartbeats gezählt.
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

Alle Eingaben werden geprüft. Fehler als `ApiError` mit deutschen Texten, `fields` für Formularfehler. Unbekannte Felder verwerfen.

## Öffentlicher Port

Mit `PUBLIC_PORT` (z. B. 3002) öffnet der Server einen zweiten Listener auf `HOST`, der nur die öffentlichen Statusseiten ausliefert. Er ist für einen Proxy auf eigener Domain gedacht, etwa `https://status.example.org/status/<slug>`. `PORT` bleibt für Verwaltung, API, Push und PK95 Core zuständig und muss nicht öffentlich sein. Gleiche Ports sind ein Startfehler.

- **Allow-Liste** (`PublicHandler` in `internal/httpapi`) vor der vollständigen App: Nur `GET` und `HEAD` auf diese Pfade erreichen die App. Alles andere beantwortet der Port mit `404 Nicht gefunden`, ohne die App zu berühren, auch mit gültiger Sitzung oder Core-Token. Eine später hinzugefügte Route bleibt so von selbst außen vor.
  - `/status`, `/status/<slug>` (Slug `[A-Za-z0-9-]{1,60}`, optional mit `/` am Ende): `index.html`
  - `/api/public/status`, `/api/public/status/<slug>`
  - `/favicon.svg`
  - Die Dateien unter `/assets/`, die der Einstieg und `src/public/PublicStatus.tsx` statisch importieren, laut `dist/web/.vite/manifest.json`, mit ihren CSS-Dateien. Den Admin-Chunk liefert der Port nicht aus. Fehlt das Manifest, liefert er keine Dateien und schreibt eine Warnung ins Log.
- **Gesperrt** sind damit unter anderem `/`, die Admin-Routen der Oberfläche, `/api/health`, `/api/auth/*`, `/api/monitors*`, `/api/channels*`, `/api/status-pages*`, `/api/events`, `/api/push/*` und `/core/*`. Pfade, die erst nach dem Auflösen von `..` oder `%2e` woandershin führen, prüft die Liste nach dem Parsen der URL, also auf demselben Pfad, den die Routen sehen.
- `TRUST_PROXY` und `PUBLIC_URL` braucht der öffentliche Port nicht. Er wertet keine Client-Adresse aus, setzt keine Cookies, nimmt keine mutierenden Anfragen an, und die Seite lädt alles über relative Pfade. Beide gelten weiter nur für `PORT`: `PUBLIC_URL` ist die Basis der Push-URLs und darf deshalb nicht auf die Statusdomain zeigen, denn dort antwortet `/api/push/*` mit 404.
- Die Basis-URL der Statusseiten kennt Uptime nicht und braucht sie nicht. Wer die Links baut, etwa PK95 Core, nimmt seine eigene Domain und die `slug` der freigegebenen Seiten aus `GET /api/status-pages`.

## Sicherheit

Der Server steht öffentlich im Internet.

- **Ersteinrichtung:** Ohne Admin erzeugt der Server beim Start einen Einmal-Token und schreibt ihn ins Log. `POST /api/auth/setup` verlangt ihn (Vergleich in konstanter Zeit), damit niemand eine frische Instanz übernehmen kann. Nach der Einrichtung ist die Route dauerhaft gesperrt.
- **Passwörter:** `crypto.scrypt` mit Salt, asynchron, Mindestlänge 10. Vergleich in konstanter Zeit, auch bei unbekanntem Benutzer (Dummy-Hash), damit Benutzernamen nicht erratbar sind.
- **Sitzungen:** Cookie `uptime_session`, 32 Zufallsbytes, in der DB nur als SHA-256. `HttpOnly`, `SameSite=Strict`, `Secure` bei HTTPS, `Path=/`. Mit „Angemeldet bleiben“ (`remember: true` beim Login) 30 Tage gleitend und mit `Max-Age`, sonst ohne `Max-Age` (endet mit dem Browser) und 12 Stunden gleitend. Sitzungen von vor 1.5.0 gelten wie „Angemeldet bleiben“. Passwortwechsel beendet alle anderen Sitzungen.
- **Passkeys** (nur eigenständig mit `PK95_UI_URL`, sonst 404; unter Core 404, auf dem öffentlichen Port nicht erreichbar): `GET /login/passkey/options` und `POST /login/passkey` (`{credential, remember}`, zählt gegen das Login-Rate-Limit), `GET /account/passkeys`, `GET /account/passkeys/options`, `POST /account/passkeys` (`{name, credential}`, Name 1–60 Zeichen), `DELETE /account/passkeys/:id`, `POST /account/confirm` (`{password}`). Mutierende Pfade prüfen Origin und CSRF wie `/api`. Anlegen und Entfernen verlangen ein in den letzten 15 Minuten bestätigtes Passwort, sonst 423; ein Passwort-Login oder die Einrichtung zählt als bestätigt, ein Passkey-Login nicht. Ungültige Antworten des Authenticators, ein falsches Passwort, ein ungültiger Name und eine abgelaufene Challenge geben 422. Challenges liegen nur im Speicher, gelten 5 Minuten und einmal; die Login-Challenge ist an das CSRF-Cookie gebunden, die zum Anlegen an die Sitzung. Discoverable Credentials, `userVerification: preferred`, Attestation `none`. Tabelle `passkeys` (öffentlicher Schlüssel, Zähler, Transports, AAGUID, Name, Zeiten). Schlüssel, Challenges und Credentials stehen nie im Log.
- **Rate-Limit:** Login, Setup und Passwortwechsel: 5 Fehlversuche je IP in 15 Min., IPv6 gebündelt je /64-Netz. Es gibt bewusst keine globale Obergrenze für Fehlversuche: Wer genug Adressen hat, könnte sie füllen und damit auch die richtige Anmeldung aussperren. Push: 60 Anfragen je Token pro Minute. Speicher begrenzen.
- **CPU-Schutz:** Jeder `scrypt`-Lauf für eine Anfrage geht durch ein Semaphor: höchstens 2 gleichzeitig, höchstens 16 in einer FIFO-Warteschlange. Ist sie voll, verdrängt beim Login eine Anfrage aus einem Netz (IPv4 /16, IPv6 /32), das länger nicht bedient wurde, die wartende Anfrage aus dem zuletzt bedienten Netz. Wer gerade flutet, wird ständig bedient und verliert deshalb seinen Platz an jeden, der es nicht wurde: Eine richtige Anmeldung aus einem anderen Netz kommt durch, sobald ein Platz frei ist. Ohne Platz antwortet der Server sofort mit 429 und `Retry-After`, ohne dass das einen Fehlversuch kostet. Speicher und CPU bleiben begrenzt (Warteschlange und Netzliste haben feste Obergrenzen). Grenzen: Bringt ein Angreifer so schnell immer neue, noch nie bediente Netze, wie der Server arbeitet, oder sitzt er im selben Netz wie der Admin, hängt die Chance wieder vom Anteil am Verkehr ab. Bestehende Sitzungen sind davon nicht betroffen. Die Zahl der Rateversuche ist nur noch durch diese Rechenleistung und die Zahl der Adressen des Angreifers begrenzt, deshalb die Mindestlänge des Passworts.
- **CSRF:** Mutierende `/api`-Routen außer Push verlangen `Content-Type: application/json` und, falls `Origin` vorhanden, dass er zu `PUBLIC_URL` oder zum `Host` passt. Dazu Double Submit: `GET /api/auth/state` setzt das Cookie `uptime_csrf` (HttpOnly, SameSite=Strict) und gibt denselben Wert als `csrfToken` zurück; jede mutierende Anfrage schickt ihn als `X-CSRF-Token`. Fehlt er oder passt er nicht, antwortet der Server mit 403 und `code: "csrf"`. Unter Core und für Push entfällt das.
- **Header:** CSP (`default-src 'self'`, `style-src 'self' 'unsafe-inline'` für berechnete Positionen; kein `unsafe-eval`), `X-Content-Type-Options`, `Referrer-Policy: same-origin`, `frame-ancestors 'none'`.
- **Statusseite:** Nur explizit freigegebene Monitore, nur die Felder aus `PublicStatusResponse`. Keine internen IDs. Das ist in einem Test abzusichern.
- **Monitore** zeigen absichtlich auf beliebige Ziele, das ist nur mit Admin-Sitzung möglich. Ping nie über eine Shell.
- **Live-Stream:** Abmelden und Passwortwechsel beenden offene SSE-Verbindungen der betroffenen Sitzungen sofort, nicht erst beim nächsten Keepalive.
- Body-Limit 256 KB. Nichts Sensibles in Logs. Eine fehlgeschlagene Anmeldung wird mit der Adresse protokolliert, die für das Rate-Limit zählt, nie mit Benutzername oder Passwort.

## Oberfläche

Sprache Deutsch. Die eigene Oberfläche trägt das Design von PK95 Core: Grundlage ist das UI-Kit von Core (ab v1.35.0), abgelegt in `web/src/ui-kit/` (Theme, Schriften, Symbole) und `web/public/ui/` (`theme.js`, Logo). Die Bausteine aus `components.html` sind in `web/src/kit/` als React-Komponenten mit denselben Klassen nachgebaut, auch Bestätigungsdialog, Formulardialog und Toasts. Tailwind 4 baut daraus `web/src/styles/app.css`. Inhaltlich entsprechen die Seiten den Uptime-Seiten in Core (`app/Modules/Uptime/*`, `resources/views/modules/uptime/*`): Titel, Texte, Spalten und Reihenfolge sind dieselben. Was nur diese Oberfläche hat, steht im selben Stil daneben.

Routen (History API): `/` Monitore, `/monitors/:id` Verlauf eines Monitors, `/status-pages` Statusseiten und `/status-pages/:id` (öffnet den Dialog der Seite), `/channels` Benachrichtigungen, `/settings` Einstellungen, `/login` Anmeldung und Ersteinrichtung, `/status/:slug` öffentliche Seite ohne Login, `/status` die erste öffentliche Seite.

**Grundsätze**

- Seitenrahmen wie in Core: feste obere Leiste mit Logo, Hell/Dunkel und Benutzermenü, links die Seitenleiste (einklappbar, gemerkt in `menu-eingeklappt`; mobil als Schublade). Hell und Dunkel über `color-theme` wie in Core.
- Status nie nur über Farbe: Abzeichen mit Text (Online, Warnung, Offline, Ausstehend, Pausiert).
- Tooltips über `data-tip`, auch per Tastaturfokus. Dialoge fangen den Fokus, Esc schließt, ungespeicherte Änderungen fragen vor dem Schließen. Nach einem Seitenwechsel liegt der Fokus auf dem Titel.
- Lade-Skelette statt Spinner, Leerzustand mit klarer nächster Aktion, Fehler als gelber Hinweis.

**Anmeldung**: Seite `/login` nach der Vorlage `login.html` des Kits. Vor dem ersten Login legt sie mit dem Setup-Token aus dem Log das Konto an. Nach der Anmeldung geht es zur vorher aufgerufenen Seite zurück. Ab 1024 px steht rechts neben der Karte die animierte Zeichnung des Kits (`/ui/plans/uptime.svg`, dunkel `uptime-dark.svg`, beide ohne Anmeldung), darunter nur die Karte. Unter Core gibt es die Seite nicht.

**Monitore** (wie Core): Kopf mit Zählung („5 Monitore · 4 online · 1 offline“), Suche und „Monitor anlegen“. Je Gruppe ein Abschnitt, „Ohne Gruppe“ zuletzt, innerhalb Ausfälle oben. Zeile: Statusabzeichen, Name, „Typ · Ziel“, Balken der letzten 24 Stunden (48 halbe Stunden, Tooltip je Balken, unter `lg` eigene Zeile, auf dem Telefon die letzten 12 Stunden), Verfügbarkeit 24 h, letzte Antwortzeit und die Knöpfe Jetzt prüfen, Pausieren/Fortsetzen, Bearbeiten, Löschen. Ein Klick auf die Zeile klappt die Details auf (Status seit, Letzte Prüfung, Meldung, Verfügbarkeit, Ø Antwortzeit, Intervall, Zertifikat, Push-URL, letzte Vorfälle) mit dem Weg zum Verlauf. Nur hier: Gruppe umbenennen, zusammenführen oder auflösen über den Stift neben dem Gruppennamen.

**Monitor-Dialog** (wie Core): Name, Gruppe, Typ (beim Bearbeiten fest), Abschnitt „Ziel“ mit den Feldern des Typs, Abschnitt „Prüfung“ mit Intervall, Zeitlimit, Wiederholungen und Abstand. Nur hier: Kanäle wählen und „Testen“ mit Ergebnis im Fuß des Dialogs. Fehler direkt am Feld.

**Verlauf** (`/monitors/:id`, nur hier): Kennzahlen (Verfügbarkeit 24 h / 7 T / 30 T / 90 T, Ø Antwortzeit), Details, Antwortzeit-Diagramm mit Zeitraum 1 Std. bis 30 Tage, letzte Prüfungen, Vorfälle. Bei Push die URL mit Kopieren.

**Statusseiten (Verwaltung)** (wie Core): Liste mit Titel, „Öffentlich“ oder „Aus“, Adresse, Zahl der Monitore und Zeitraum, Öffnen, Link kopieren, Bearbeiten, Löschen. Dialog mit Titel, Adresse, Zeitraum der Balken, Beschreibung, „Öffentlich erreichbar“ und je Monitor Anzeigename und Gruppe. Nur hier: Reihenfolge der Monitore ändern.

**Benachrichtigungen** (nach der Seite in Core): Kanäle mit Typ, „Aus“, letzter Zustellung oder sichtbarem Fehler, Testen, Ein/Aus, Bearbeiten, Löschen. Dialog je Typ mit kurzer Anleitung, die Telegram-Chatsuche. Gesetzte Geheimnisse erscheinen als „gesetzt“ und lassen sich ersetzen, nie lesen.

**Öffentliche Statusseite** (`/status/:slug`): dasselbe Design ohne Seitenleiste, oben Logo und Hell/Dunkel. Gesamtzustand, Gruppen, je Dienst die Balken des gewählten Zeitraums mit Tooltip, Uptime-Prozent, darunter jüngste Vorfälle. Lädt alle 60 s neu. Bei `enabled: false` freundlicher Hinweis. Eigener kleiner Code-Pfad (`React.lazy`), lädt nicht den Admin-Code.

Bei getrennter SSE-Verbindung ein Hinweis, dass die Anzeige veraltet sein kann, und automatischer Neuaufbau mit anschließendem Nachladen.

**Bewusst nicht in Version 1**: mehrere Benutzer, Wartungsfenster, Tags, Fremd-Importe.

## Auslieferung

`Dockerfile` (mehrstufig, Debian slim mit `iputils-ping`, läuft als Nicht-root mit uid 1000 wie die Versionen bis 1.8, `HEALTHCHECK` mit `pk95uptime healthcheck` auf `/api/health` über `PORT`, `EXPOSE 3001 3002`), `docker-compose.yml` (App plus Caddy für automatisches HTTPS, benanntes Volume, `cap_add: NET_RAW`, nur Caddy veröffentlicht Ports), `Caddyfile` mit `{$DOMAIN}`, `.env.example`, `.dockerignore`.

Ohne Docker, hinter einem vorhandenen Reverse Proxy: `deploy/deploy.sh` baut den aktuellen Commit und überträgt das Programm per SSH, `deploy/remote-install.sh` tauscht auf dem Server die Version und stellt bei fehlgeschlagener Gesundheitsprüfung die vorige wieder her. Dazu `deploy/pk95uptime.service` (gehärteter systemd-Dienst, Ping über ICMP-Datagramm-Sockets) und `deploy/pk95uptime.env.example`. Das Node.js der Versionen bis 1.8 in `/opt/pk95uptime-node` bleibt, solange die vorige Version es braucht. Findet das Skript eine Installation unter den Namen bis Version 1.3 (Dienst `uptime`, `/etc/uptime.env`, `/var/lib/uptime`), stellt es sie einmalig um: Einstellungen und Daten werden kopiert, der alte Dienst gestoppt und erst entfernt, wenn der neue antwortet, sonst wieder gestartet.

`README.md` auf Deutsch: Installation auf dem VPS Schritt für Schritt, DNS, Setup-Token aus dem Log, Update, Backup der Daten, Ping-Rechte, Hinweis auf eine externe Überwachung des Monitors selbst, da er seinen eigenen Ausfall nicht melden kann.

## Demo-Modus

Nach `ui-kit/README.md` → „Demo mode“ in PK95 Core v1.39.0, Paket `internal/demo`:

- **Daten:** bei jedem Start eine frische SQLite in einem temporären Ordner (`pk95uptime-demo-*`), nie in `DATA_DIR`;
  beim Beenden gelöscht. Inhalt aus Core `app/Demo/Apps/UptimeDemo.php`: 13 Monitore, 24 h Heartbeats im echten
  Intervall, davor 10-Minuten-Schritte bis 30 Tage, Tagesstatistik über 90 Tage passend zu Cores 7/30/90-Tage-Werten,
  Vorfälle, zwei Statusseiten, zwei abgeschaltete Kanäle. Zeiten relativ zum Start. Adressen 1:1 wie in Core
  (Muster-GmbH-LAN `192.168.10.0/24`, `198.51.100.24`, Resolver `1.1.1.1` nur angezeigt).
- **Anmeldung:** `demo` / `pk95-demo-2026`, angelegt beim Start. `AuthState.demo` schaltet den Hinweis über dem
  Login-Formular und das Banner über jeder Seite ein (beide 1:1 aus den PK95:DEMO-Blöcken).
- **Nichts nach außen:** der Scheduler und „Testen“ laufen gegen einen erfundenen Checker (drucker-eg bleibt offline,
  wiki behält die Zertifikatswarnung, jedes andere Ziel ist online); der Notifier verschickt nichts und trägt „In der Demo
  werden keine Benachrichtigungen verschickt.“ als Fehler ein.
- **Schreibgeschützt:** eine Prüfung vor allen Routen (`internal/httpapi`) lehnt jede Anfrage außer `GET`, `HEAD` und
  `OPTIONS` mit `403 {"error": "In der Demo nicht möglich."}` ab, auch unter `/account`, `/login` und `/core`. Eine neue
  Route ist damit von selbst gesperrt. `/api/push/*` ist mit jeder Methode gesperrt, weil dort auch `GET` schreibt.
  Die Oberfläche zeigt die Antwort als Toast.
- **Ausnahmen** stehen nur in `internal/demo/lock.go`, jede mit Begründung: `POST /api/auth/login`,
  `POST /api/auth/logout`, `POST /api/monitors/test` und `POST /api/monitors/:id/check-now`. „Jetzt prüfen“ liefert in
  der Demo ein erfundenes Ergebnis und speichert keinen Heartbeat. Das Anmelde-Limit bleibt an.
- **Passkeys:** `GET /account/passkeys` liefert `[]`, die Options-Pfade antworten ebenfalls mit 403.
