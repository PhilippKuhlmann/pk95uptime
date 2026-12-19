# PK95 Uptime: Betrieb

Ergänzungen zur [README](../README.md): andere Installationswege, Sicherung, Ping, Push-Monitore und die
technischen Details des Betriebs unter PK95 Core. Die Spezifikation steht in [SPEC.md](SPEC.md).

## Aus dem Quellcode mit Docker Compose

Die Datei `docker-compose.yml` im Repository baut das Image selbst und stellt Caddy für HTTPS davor. Sie liest
`DOMAIN`, `TZ` und `RETENTION_DAYS` aus `.env`.

Voraussetzungen: ein Server mit Docker und dem Compose-Plugin, eine Domain und die Ports 80 und 443 in der Firewall.

**1. DNS einrichten.** Lege einen `A`-Eintrag (und bei IPv6 einen `AAAA`-Eintrag) für deine Domain an, zum Beispiel
`uptime.example.com`, der auf die IP des Servers zeigt. Warte, bis er aufgelöst wird:

```sh
dig +short uptime.example.com
```

Caddy holt das HTTPS-Zertifikat erst, wenn der Eintrag stimmt.

**2. Code holen und konfigurieren.**

```sh
git clone https://github.com/PhilippKuhlmann/pk95uptime.git
cd pk95uptime
cp .env.example .env
nano .env   # DOMAIN eintragen, TZ bei Bedarf anpassen
```

**3. Starten.**

```sh
docker compose up -d --build
```

**4. Einrichten.** Den Setup-Token liest du mit `docker compose logs app | grep Setup-Token`. Danach öffnest du
`https://<deine Domain>`, gibst den Token ein und legst Benutzername und Passwort an.

**Update:**

```sh
cd pk95uptime
git pull
docker compose up -d --build
```

Hier heißt der Dienst `app` und das Volume `uptime_data`. Setze diese Namen in die Befehle zur Sicherung unten ein.

## Ohne Docker, als systemd-Dienst

Für einen Server, auf dem schon ein Reverse Proxy läuft, zum Beispiel Caddy oder ein Proxy-Panel, und auf dem deshalb
Port 80 und 443 belegt sind. PK95 Uptime läuft dann als systemd-Dienst und lauscht nur auf `127.0.0.1:3001`. Gebaut
wird auf deinem Rechner, per SSH kommt nur das fertige Programm auf den Server. Der Server braucht weder Go noch Node.js
noch Zugang zu GitHub.

Voraussetzungen: auf deinem Rechner Go ab 1.26 und Node.js 26, auf dem Server SSH-Zugang als root, Debian oder Ubuntu mit
systemd und ein freier Port 3001.

**1. Installieren.** Führe das auf deinem Rechner im Projektordner aus:

```sh
deploy/deploy.sh root@server --url https://uptime.example.com
```

**2. Im Proxy eintragen.** Lege einen Reverse-Proxy-Host für deine Domain an, Ziel `http://127.0.0.1:3001`. Der Zugriff
muss öffentlich bleiben, sonst sind Statusseite und Heartbeat-URLs nicht erreichbar. Filter gegen „häufige Angriffe“
können Heartbeat-Meldungen treffen, lass sie im Zweifel aus.

**3. Einrichten.** Hol den Setup-Token und öffne die Domain:

```sh
ssh root@server 'journalctl -u pk95uptime -o cat | grep Setup-Token | tail -1'
```

**Update:** Committe deine Änderungen und führe das Skript ohne `--url` aus. Antwortet die neue Version nicht, stellt es
die vorige wieder her. Eine Installation, die noch als Dienst `uptime` läuft, stellt es dabei auf `pk95uptime` um und
übernimmt Einstellungen und Daten. Mit `--dry-run` prüft es nur, ob das Programm auf dem Server startet, und zeigt
Änderungen an der Dienstdatei, ohne etwas zu ändern. Das Node.js älterer Versionen in `/opt/pk95uptime-node` entfernt das
zweite Update, denn bis dahin braucht es die vorige Version.

```sh
deploy/deploy.sh root@server
```

| Was | Wo |
|---|---|
| Einstellungen | `/etc/pk95uptime.env`, danach `systemctl restart pk95uptime` |
| Daten | `/var/lib/pk95uptime` |
| Programm | `/opt/pk95uptime`, die vorige Version in `/opt/pk95uptime.prev` |
| Log | `journalctl -u pk95uptime -f` |

**Backup:** Stoppe den Dienst und kopiere `/var/lib/pk95uptime`.

```sh
ssh root@server 'systemctl stop pk95uptime && tar czf /root/pk95uptime-$(date +%F).tar.gz -C /var/lib/pk95uptime . ; systemctl start pk95uptime'
```

**Der Proxy muss `X-Forwarded-For` selbst setzen,** sonst könnten Angreifer das Login-Limit mit erfundenen Adressen
umgehen. Caddy tut das. Läuft der Dienst ohne Proxy, entferne `TRUST_PROXY` aus `/etc/pk95uptime.env`.

## Sicherung mit Docker

Alle Daten liegen im Volume unter `/data`. SQLite läuft im WAL-Modus, die reine Datei `uptime.db` zu kopieren reicht
deshalb nur bei gestopptem Dienst. Mit der `compose.yaml` aus der README:

```sh
docker compose stop pk95uptime
docker run --rm -v pk95uptime_pk95uptime-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/pk95uptime-$(date +%F).tar.gz -C /data .
docker compose start pk95uptime
```

Der Name des Volumes richtet sich nach dem Projektordner, `docker volume ls` zeigt ihn. Zum Wiederherstellen den Dienst
stoppen, das Archiv ins Volume entpacken und wieder starten. Die Datenbank wird beim Start einer neuen Version
automatisch migriert. Sichere sie vorher, wenn du auf Nummer sicher gehen willst.

Jedes Backup enthält die Zugangsdaten deiner Benachrichtigungskanäle (Bot-Token, Webhook-URLs, SMTP-Passwort) im
Klartext. Bewahre es entsprechend auf.

## Ping-Rechte

Ping-Monitore rufen `ping` aus dem Image auf, der Container läuft als Benutzer `uptime` (uid 1000). Es gibt
zwei Wege, die beide in der `compose.yaml` der README stehen:

- `sysctls: net.ipv4.ping_group_range: "0 2147483647"` erlaubt ICMP-Datagramm-Sockets ohne besondere Rechte. So macht
  es PK95 Core (dort `"0 65535"`, weil ein unprivilegierter LXC nur 65536 Gruppen-IDs abbildet).
- `cap_add: NET_RAW` erlaubt Raw-Sockets. `docker-compose.yml` im Repository entzieht dem Container alle Capabilities
  bis auf diese.

Meldet ein Ping-Monitor „Keine Berechtigung für Ping (NET_RAW fehlt)“, fehlt beides, zum Beispiel weil der Container
ohne die Compose-Datei gestartet wurde.

Ohne Docker unter Linux: Prüfe, ob `ping` als normaler Benutzer funktioniert. Falls nicht, hilft
`sudo setcap cap_net_raw+ep "$(command -v ping)"`.

## IPv6 und das Rate-Limit prüfen

Noch nicht auf einem echten Server überprüftes Risiko: Das Standardnetz von Docker kennt nur IPv4. Mit einem
`AAAA`-Eintrag können deshalb alle IPv6-Clients als dieselbe Adresse des Docker-Gateways erscheinen und sich ein
Rate-Limit teilen. Dann könnten fünf Fehlversuche eines Fremden auch deine Anmeldung über IPv6 für 15 Minuten sperren.

So prüfst du es, von einem Rechner mit IPv6. Der Aufruf zählt als ein Fehlversuch:

```sh
curl -6 -X POST -H 'Content-Type: application/json' \
  -d '{"username":"test","password":"test"}' https://uptime.example.com/api/auth/login
docker compose logs pk95uptime | grep 'Anmeldung fehlgeschlagen'
```

Steht am Ende der Zeile dein IPv6-Netz (zum Beispiel `2001:db8:1:2::/64`), ist alles in Ordnung. Steht dort eine private
IPv4-Adresse wie `172.18.0.1`, teilen sich die IPv6-Clients ein Limit. Dann entferne den `AAAA`-Eintrag oder aktiviere
IPv6 für das Compose-Netz.

## Den Monitor von außen überwachen

PK95 Uptime kann seinen eigenen Ausfall nicht melden. Fällt der Server aus, bleibt jede Benachrichtigung aus, und die
Stille sieht genauso aus wie ein Zustand ohne Störungen. Richte deshalb bei einem externen Dienst eine Überwachung von
`https://uptime.example.com/api/health` ein. Die Route antwortet ohne Anmeldung mit
`{ "ok": true, "schedulerRunning": true }` und mit Status 503, wenn etwas nicht stimmt.

## Push-Monitore

Ein Push-Monitor wartet auf ein Signal, zum Beispiel am Ende eines Cronjobs. Die URL steht in den Details des Monitors:

```sh
curl -fsS "https://uptime.example.com/api/push/TOKEN"
curl -fsS "https://uptime.example.com/api/push/TOKEN?status=down&msg=Backup%20fehlgeschlagen"
curl -fsS "https://uptime.example.com/api/push/TOKEN?ping=42"
```

Bleibt das Signal länger als Intervall plus Kulanzzeit aus, gilt der Monitor als ausgefallen. Nach einem Neustart des
Servers läuft die Frist neu ab dem Startzeitpunkt. Die Einstellung „Wiederholungen“ gilt für Push-Monitore nicht, denn
jedes Signal ist eine eindeutige Aussage. Behandle die URL wie ein Passwort: Wer sie kennt, kann den Status des Monitors
setzen.

Die Basis der URL ist `PUBLIC_URL`. Push gibt es nur auf `PORT`, nicht auf dem Port für die Statusseiten.

## Statusseiten auf eigener Domain

Mit `PUBLIC_PORT` (z. B. `3002`) öffnet Uptime einen zweiten Port nur für die öffentlichen Statusseiten. Ein Proxy
leitet die Statusdomain dorthin, etwa `https://status.example.com` → `http://pk95uptime:3002`. Die Seiten liegen dann unter
`https://status.example.com/status/<slug>`.

- Port 3002 liefert nur `/status`, `/status/<slug>`, `GET /api/public/status[/<slug>]` und die Dateien der öffentlichen
  Seite. Alles andere beantwortet er mit 404: Verwaltung, `/api/*`, Push, Anmeldung, Live-Stream und `/core/*`.
- `TRUST_PROXY` und `PUBLIC_URL` sind für diesen Port nicht nötig. `PUBLIC_URL` bleibt die Basis der Push-URLs und darf
  nicht auf die Statusdomain zeigen, dort gibt es keine Push-URLs.
- Wer die Links baut, etwa PK95 Core, nimmt seine eigene Domain und die `slug` der freigegebenen Seiten aus
  `GET /api/status-pages`. Uptime meldet dafür keine eigene Basis-URL.

Die genaue Allow-Liste steht in [SPEC.md → Öffentlicher Port](SPEC.md#öffentlicher-port).

## Technik unter PK95 Core

PK95 Core startet Uptime als Container `pk95-uptime` (Image `ghcr.io/philippkuhlmann/pk95-uptime`, Tag `latest`) im Netz
`pk95` und setzt `PK95_CORE_MODE=1`, `PK95_CORE_URL`, `PK95_CORE_TOKEN`, `DATA_DIR=/data`, `RETENTION_DAYS=90` und
`PUBLIC_PORT=3002`. In diesem Core-Modus gilt:

- Die Verwaltung läuft über die Oberfläche von Core. Eigene Admin-Oberfläche, Ersteinrichtung und Login sind
  abgeschaltet. Die `/api/*`-Routen akzeptieren nur noch `Authorization: Bearer <PK95_CORE_TOKEN>`.
- Port 3001 bleibt im Netz `pk95`. Veröffentlicht ist nur Port 3002 mit den Statusseiten. Push-URLs sind deshalb unter
  Core derzeit nur aus dem Netz `pk95` erreichbar.
- Ausfälle, Erholungen und Zertifikatswarnungen gehen als Ereignisse an Core (`POST {PK95_CORE_URL}/api/v1/events`).
  Core verschickt die Benachrichtigungen, die Kanäle von Uptime bleiben ungenutzt.
- `/core/health`, `/core/manifest` und `/core/backup/prepare` erfüllen das App-Protokoll v1 von PK95 Core. Manifest und
  Health melden die Version aus dem Release-Tag.
- Ping läuft über `net.ipv4.ping_group_range`, ohne zusätzliche Capabilities.
