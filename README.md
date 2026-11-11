# PK95 Uptime

Selbst gehostetes Monitoring für Websites, Server und Cronjobs: HTTP, TCP, Ping, DNS, Zertifikate und Push. Mit Benachrichtigungen über Telegram, Discord, Slack und E-Mail sowie einer öffentlichen Statusseite.

## Installation auf dem VPS

Voraussetzungen: ein Server mit Docker und dem Compose-Plugin, eine Domain und die Ports 80 und 443 in der Firewall.

**1. DNS einrichten.** Lege einen `A`-Eintrag (und bei IPv6 einen `AAAA`-Eintrag) für deine Domain an, zum Beispiel `status.example.com`, der auf die IP des Servers zeigt. Warte, bis er aufgelöst wird:

```sh
dig +short status.example.com
```

Caddy holt das HTTPS-Zertifikat erst, wenn der Eintrag stimmt.

**2. Code holen und konfigurieren.**

```sh
git clone <repository-url> uptime
cd uptime
cp .env.example .env
nano .env   # DOMAIN eintragen, TZ bei Bedarf anpassen
```

**3. Starten.**

```sh
docker compose up -d --build
```

**4. Setup-Token aus dem Log lesen.** Beim ersten Start gibt es noch keinen Administrator. Der Server schreibt einen Einmal-Token ins Log, damit niemand sonst eine frische Instanz übernehmen kann:

```sh
docker compose logs app | grep Setup-Token
```

Bei jedem Neustart ohne Administrator entsteht ein neuer Token.

**5. Einrichten.** Öffne `https://deine-domain`, gib den Token ein und lege Benutzername und Passwort an (mindestens 10 Zeichen). Danach ist die Einrichtung dauerhaft gesperrt.

## Installation ohne Docker

Für einen Server, auf dem schon ein Reverse Proxy läuft, zum Beispiel Caddy oder ein Proxy-Panel, und auf dem deshalb Port 80 und 443 belegt sind. PK95 Uptime läuft dann als systemd-Dienst und lauscht nur auf `127.0.0.1:3001`. Node 26 kommt in einen eigenen Ordner, andere Anwendungen auf dem Server behalten ihre Version. Der Server braucht keinen Zugang zu GitHub, denn der aktuelle Commit wird von deinem Rechner per SSH übertragen.

Voraussetzungen: SSH-Zugang als root, Debian oder Ubuntu mit systemd, ein freier Port 3001.

**1. Installieren.** Führe das auf deinem Rechner im Projektordner aus:

```sh
deploy/deploy.sh root@server --url https://status.example.com
```

**2. Im Proxy eintragen.** Lege einen Reverse-Proxy-Host für deine Domain an, Ziel `http://127.0.0.1:3001`. Der Zugriff muss öffentlich bleiben, sonst sind Statusseite und Heartbeat-URLs nicht erreichbar. Filter gegen „häufige Angriffe“ können Heartbeat-Meldungen treffen, lass sie im Zweifel aus.

**3. Einrichten.** Hol den Setup-Token und öffne die Domain:

```sh
ssh root@server 'journalctl -u uptime -o cat | grep Setup-Token | tail -1'
```

**Update:** Committe deine Änderungen und führe das Skript ohne `--url` aus. Antwortet die neue Version nicht, stellt es die vorige wieder her. Mit `--dry-run` baut es nur auf dem Server und zeigt Änderungen an der Dienstdatei, ohne etwas zu ändern.

```sh
deploy/deploy.sh root@server
```

**Betrieb:**

| Was | Wo |
|---|---|
| Einstellungen | `/etc/uptime.env`, danach `systemctl restart uptime` |
| Daten | `/var/lib/uptime` |
| Programm | `/opt/uptime`, die vorige Version in `/opt/uptime.prev` |
| Log | `journalctl -u uptime -f` |

**Backup:** Stoppe den Dienst und kopiere `/var/lib/uptime`. Auch dieses Backup enthält die Zugangsdaten deiner Benachrichtigungskanäle im Klartext.

```sh
ssh root@server 'systemctl stop uptime && tar czf /root/uptime-$(date +%F).tar.gz -C /var/lib/uptime . ; systemctl start uptime'
```

**Der Proxy muss `X-Forwarded-For` selbst setzen,** sonst könnten Angreifer das Login-Limit mit erfundenen Adressen umgehen. Caddy tut das. Läuft der Dienst ohne Proxy, entferne `TRUST_PROXY` aus `/etc/uptime.env`.

## Update

```sh
cd uptime
git pull
docker compose up -d --build
```

Die Datenbank wird beim Start automatisch migriert. Sichere sie vorher, wenn du auf Nummer sicher gehen willst.

## Backup

Alle Daten liegen im Docker-Volume `uptime_data` in `/data`. SQLite läuft im WAL-Modus, die reine Datei `uptime.db` zu kopieren reicht deshalb nur bei gestopptem Dienst.

```sh
docker compose stop app
docker run --rm -v uptime_uptime_data:/data -v "$PWD":/backup alpine \
  tar czf /backup/uptime-$(date +%F).tar.gz -C /data .
docker compose start app
```

Der Name des Volumes richtet sich nach dem Projektordner, `docker volume ls` zeigt ihn. Zum Wiederherstellen den Dienst stoppen, das Archiv ins Volume entpacken und wieder starten.

Das Backup enthält die Zugangsdaten deiner Benachrichtigungskanäle (Bot-Token, Webhook-URLs, SMTP-Passwort) im Klartext. Bewahre es entsprechend auf.

## Ping-Rechte

Ping braucht Raw-Sockets. `docker-compose.yml` entzieht dem Container alle Capabilities bis auf `NET_RAW`. Meldet ein Ping-Monitor „Keine Berechtigung für Ping“, fehlt diese Capability, zum Beispiel weil der Container ohne die Compose-Datei gestartet wurde.

Ohne Docker unter Linux: Prüfe, ob `ping` als normaler Benutzer funktioniert. Falls nicht, hilft `sudo setcap cap_net_raw+ep "$(command -v ping)"`.

## IPv6 und das Rate-Limit prüfen

Noch nicht auf einem echten Server überprüftes Risiko: Das Standardnetz von Docker kennt nur IPv4. Mit einem `AAAA`-Eintrag können deshalb alle IPv6-Clients als dieselbe Adresse des Docker-Gateways erscheinen und sich ein Rate-Limit teilen. Dann könnten fünf Fehlversuche eines Fremden auch deine Anmeldung über IPv6 für 15 Minuten sperren.

So prüfst du es, von einem Rechner mit IPv6. Der Aufruf zählt als ein Fehlversuch:

```sh
curl -6 -X POST -H 'Content-Type: application/json' \
  -d '{"username":"test","password":"test"}' https://deine-domain/api/auth/login
docker compose logs app | grep 'Anmeldung fehlgeschlagen'
```

Steht am Ende der Zeile dein IPv6-Netz (zum Beispiel `2001:db8:1:2::/64`), ist alles in Ordnung. Steht dort eine private IPv4-Adresse wie `172.18.0.1`, teilen sich die IPv6-Clients ein Limit. Dann entferne den `AAAA`-Eintrag oder aktiviere IPv6 für das Compose-Netz.

## Überwache den Monitor von außen

PK95 Uptime kann seinen eigenen Ausfall nicht melden. Fällt der Server aus, bleibt jede Benachrichtigung aus, und die Stille sieht genauso aus wie ein Zustand ohne Störungen. Richte deshalb bei einem externen Dienst eine Überwachung von `https://deine-domain/api/health` ein. Die Route antwortet ohne Anmeldung mit `{ "ok": true, "schedulerRunning": true }` und mit Status 503, wenn etwas nicht stimmt.

## Push-Monitore

Ein Push-Monitor wartet auf ein Signal, zum Beispiel am Ende eines Cronjobs. Die URL steht in den Details des Monitors:

```sh
curl -fsS "https://deine-domain/api/push/TOKEN"
curl -fsS "https://deine-domain/api/push/TOKEN?status=down&msg=Backup%20fehlgeschlagen"
curl -fsS "https://deine-domain/api/push/TOKEN?ping=42"
```

Bleibt das Signal länger als Intervall plus Kulanzzeit aus, gilt der Monitor als ausgefallen. Nach einem Neustart des Servers läuft die Frist neu ab dem Startzeitpunkt. Die Einstellung „Wiederholungen“ gilt für Push-Monitore nicht, denn jedes Signal ist eine eindeutige Aussage. Behandle die URL wie ein Passwort: Wer sie kennt, kann den Status des Monitors setzen.

## Konfiguration

| Variable | Standard | Bedeutung |
| --- | --- | --- |
| `PORT` | `3001` | Port des Servers |
| `HOST` | `0.0.0.0` | Adresse, an die der Server bindet |
| `DATA_DIR` | `./data` | Ablage der SQLite-Datenbank |
| `PUBLIC_PORT` | | Zweiter Port nur für die öffentlichen Statusseiten, z. B. `3002`. Leer heißt aus. Siehe „Statusseiten auf eigener Domain“ |
| `PUBLIC_URL` | | Öffentliche URL, für Push-URLs. Mit `https://` erhalten Cookies das Attribut `Secure` |
| `TRUST_PROXY` | | `1` wertet `X-Forwarded-For` aus. Nur hinter einem eigenen Proxy setzen, sonst lässt sich das Rate-Limit umgehen |
| `RETENTION_DAYS` | `30` | Aufbewahrung der Rohdaten in Tagen |
| `TZ` | Systemzeit | Bestimmt die Tagesgrenzen der Statistik |

## Betrieb unter PK95 Core

PK95 Core startet Uptime als Container `pk95-uptime` (Image `ghcr.io/philippkuhlmann/pk95-uptime`) und setzt
`PK95_CORE_MODE=1`, `PK95_CORE_URL` und `PK95_CORE_TOKEN`. In diesem Core-Modus gilt:

- Die Verwaltung läuft über die Oberfläche von Core. Eigene Admin-Oberfläche, Ersteinrichtung und Login sind abgeschaltet.
  Die `/api/*`-Routen akzeptieren nur noch `Authorization: Bearer <PK95_CORE_TOKEN>`.
- Öffentliche Statusseiten (`/status/…`) und Push-URLs bleiben erreichbar.
- Ausfälle, Erholungen und Zertifikatswarnungen gehen als Ereignisse an Core (`POST {PK95_CORE_URL}/api/v1/events`).
  Core verschickt die Benachrichtigungen, die Kanäle hier bleiben ungenutzt.
- `/core/health`, `/core/manifest` und `/core/backup/prepare` erfüllen das App-Protokoll v1 von PK95 Core.

Ohne `PK95_CORE_MODE` läuft Uptime wie bisher eigenständig.

### Statusseiten auf eigener Domain

Unter Core ist `PORT` (3001) nur im Docker-Netz erreichbar. Für die öffentlichen Statusseiten setzt Core `PUBLIC_PORT=3002`
und leitet die Statusdomain dorthin weiter, etwa `https://status.example.de` → `http://pk95-uptime:3002`.
Die Seiten liegen dann unter `https://status.example.de/status/<slug>`.

- Port 3002 liefert nur `/status`, `/status/<slug>`, `GET /api/public/status[/<slug>]` und die Dateien der öffentlichen
  Seite. Alles andere beantwortet er mit 404: Verwaltung, `/api/*`, Push, Anmeldung, Live-Stream und `/core/*`.
  Port 3001 darf nie öffentlich werden.
- `TRUST_PROXY` und `PUBLIC_URL` sind für Port 3002 nicht nötig. `PUBLIC_URL` bleibt die Basis der Push-URLs und darf nicht
  auf die Statusdomain zeigen, dort gibt es keine Push-URLs.
- Die Links baut Core aus seiner Statusdomain und der `slug` der freigegebenen Seiten aus `GET /api/status-pages`.
  Uptime meldet dafür keine eigene Basis-URL.

Eigenständig geht das genauso: `PUBLIC_PORT=3002` setzen und nur diesen Port über den Proxy veröffentlichen.

### Releases

Core zieht das Tag `latest` und zeigt die Version aus `/core/manifest` und `/core/health` an. `latest` entsteht nur aus
einem Release-Tag:

```sh
git tag v1.2.3 && git push origin v1.2.3
```

Der Workflow baut daraus `latest`, `1.2.3`, `1.2` und `sha-…`. Die Version steht im Image als `APP_VERSION` und im Label
`org.opencontainers.image.version`. Ein Push auf `main` erzeugt nur `main` und `sha-…`. Diese Builds melden die
letzte Release-Version. Vor dem ersten Release ist das die Version aus `package.json`. Ohne `APP_VERSION`, etwa lokal,
gilt ebenfalls die Version aus `package.json`.

## Lokale Entwicklung

Voraussetzung ist Node 26.

```sh
npm install
DATA_DIR=./data npm run dev   # Server auf Port 3001, Setup-Token im Log
npm run dev:web               # Oberfläche auf Port 5173
npm test
npm run typecheck
```

Die Tests erzeugen ihre Testzertifikate zur Laufzeit und brauchen dafür `openssl` im `PATH`.
