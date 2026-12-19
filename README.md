# PK95 Uptime

Selbst gehostetes Monitoring für Websites, Server und Cronjobs: PK95 Uptime prüft deine Dienste rund um die Uhr, meldet
Ausfälle sofort und zeigt deinen Kunden oder deinem Team auf öffentlichen Statusseiten, was läuft.

Teil von PK95 – läuft eigenständig oder unter [PK95 Core](https://github.com/PhilippKuhlmann/pk95core). Mehr auf [pk95.de](https://pk95.de/produkte/uptime/). Online ausprobieren: [Demo](https://uptime.demo.pk95.de/) mit Beispieldaten, sie setzt sich jede volle Stunde zurück.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/monitors-dark.png">
  <img alt="PK95 Uptime: Monitore" src="docs/screenshots/monitors-light.png">
</picture>

## Funktionen

- **Sechs Arten von Monitoren:** HTTP(S) mit erwarteten Statuscodes und Schlüsselwort, TCP-Port, Ping, DNS-Eintrag,
  TLS-Zertifikat und Push für Cronjobs, die sich selbst melden.
- **Statusbalken und Kennzahlen:** je Monitor die letzten Prüfungen, Antwortzeiten als Diagramm und Uptime über 24 Stunden,
  7, 30 und 90 Tage.
- **Ausfälle ohne Fehlalarm:** Wiederholungen, bevor ein Monitor als ausgefallen gilt, und eine Vorfallliste mit Dauer.
- **Zertifikate im Blick:** Warnung vor dem Ablauf, zum Beispiel 14, 7, 3 und 1 Tag vorher.
- **Benachrichtigungen:** eigenständig über Telegram, Discord, Slack und E-Mail, unter PK95 Core über dessen Kanäle.
- **Öffentliche Statusseiten:** mehrere Seiten mit eigenem Zeitraum (24 Stunden bis 90 Tage), eigenen Anzeigenamen und
  Gruppen. Die echten Ziele bleiben verborgen.
- **Statusseiten auf eigener Domain:** ein eigener Port nur für die Statusseiten, die Verwaltung bleibt intern.
- **Gruppen:** Monitore nach Gruppen ordnen, umbenennen und zusammenführen.
- **Anmeldung mit Passkey:** eigenständig mit Fingerabdruck, Gesicht oder Geräte-PIN statt Passwort, dazu „Angemeldet
  bleiben“ für 30 Tage. Unter Core meldest du dich bei Core an.
- **Klein und sparsam:** ein Container mit SQLite, keine externe Datenbank.

## Screenshots

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/status-pages-dark.png">
  <img alt="PK95 Uptime: Statusseiten" src="docs/screenshots/status-pages-light.png">
</picture>

Die eigene Oberfläche im Design von PK95 Core: eine Statusseite bearbeiten, mit Anzeigenamen, Gruppen und Reihenfolge
der Monitore. Unter Core erscheinen dieselben Seiten in Core selbst.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/public-status-dark.png">
  <img alt="PK95 Uptime: öffentliche Statusseite" src="docs/screenshots/public-status-light.png">
</picture>

Eine öffentliche Statusseite mit Beispieldaten, so wie Besucher sie sehen.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/login-dark.png">
  <img alt="PK95 Uptime: Anmeldung mit Passkey" src="docs/screenshots/login-light.png">
</picture>

Die Anmeldung der eigenständigen Oberfläche mit „Angemeldet bleiben“ und Passkey.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/account-dark.png">
  <img alt="PK95 Uptime: Passkeys verwalten" src="docs/screenshots/account-light.png">
</picture>

Unter „Passkeys“ im Benutzermenü legst du Passkeys an und entfernst sie wieder.

## Installation über PK95 Core (empfohlen)

1. PK95 Core installieren: ein Befehl auf dem Proxmox-Host, siehe
   [PK95 Core → Installation](https://github.com/PhilippKuhlmann/pk95core#installation).
2. In Core links auf **Apps** gehen, unter **Verfügbar** bei „PK95 Uptime“ auf **Installieren** klicken.
3. Danach in Core einrichten:
   - **PK95 Uptime → Monitore:** mit **Monitor anlegen** die Dienste eintragen, die Uptime prüfen soll.
   - **Benachrichtigungen:** die Kanäle von Core festlegen, über die Ausfälle und Zertifikatswarnungen kommen.
   - Für öffentliche Statusseiten unter **PK95 Uptime → Statusseiten** die **Öffentliche Adresse der Statusseiten**
     eintragen, zum Beispiel `https://status.example.com`, **Speichern** und **Einrichten** klicken. Core legt dann in
     PK95 Proxy den Proxy-Host und den lokalen DNS-Eintrag an. Mit **Statusseite anlegen** entsteht eine Seite, die
     mit **Öffentlich erreichbar** sichtbar wird. Damit die Seite auch aus dem Internet erreichbar ist, muss der
     öffentliche DNS-Eintrag der Domain auf deinen PK95 Proxy zeigen.

Core lädt das Image `ghcr.io/philippkuhlmann/pk95-uptime`, startet den Container `pk95-uptime` im LXC von Core und
spricht mit ihm über die API im internen Netz `pk95`. Monitore und Statusseiten erscheinen in der Seitenleiste von
Core, eine eigene Anmeldung bei Uptime gibt es dann nicht. Updates spielst du unter **Apps** ein, oder Core übernimmt sie
nach deiner Regel unter **Updates**. Uptime braucht keine eigene IP und kein Host-Netz: Die Verwaltung (Port 3001)
bleibt im internen Netz, veröffentlicht wird nur Port 3002 mit den Statusseiten. Ping funktioniert ohne zusätzliche
Rechte. Für öffentliche Statusseiten brauchst du PK95 Proxy. Push-URLs sind unter Core derzeit nur im internen Netz
erreichbar. Details stehen in [docs/BETRIEB.md → Technik unter PK95 Core](docs/BETRIEB.md#technik-unter-pk95-core).

## Eigenständig installieren (ohne Core)

Eigenständig bringt Uptime alles selbst mit: eigene Weboberfläche mit Anmeldung, eigene Benachrichtigungskanäle und die
öffentlichen Statusseiten.

**Voraussetzungen:** ein Linux-Server mit Docker und dem Compose-Plugin, eine Domain, deren `A`-Eintrag (bei IPv6 auch
`AAAA`) auf den Server zeigt, und die Ports 80 und 443 in der Firewall. Uptime läuft im normalen Bridge-Netz und braucht
keine eigene IP. Seine Ports 3001 (Verwaltung, API, Push) und optional 3002 (nur Statusseiten) bleiben intern. Caddy
davor holt das HTTPS-Zertifikat.

Lege einen Ordner an, zum Beispiel `pk95uptime`, mit diesen zwei Dateien.

`compose.yaml`:

```yaml
services:
  pk95uptime:
    image: ghcr.io/philippkuhlmann/pk95-uptime:1.9.0
    restart: unless-stopped
    environment:
      PUBLIC_URL: https://uptime.example.com   # Basis der Push-URLs, https setzt sichere Cookies
      PK95_UI_URL: https://uptime.example.com  # Adresse der Oberfläche, schaltet Passkeys ein
      TRUST_PROXY: "1"                         # Caddy ist der einzige Weg hinein und setzt X-Forwarded-For
      RETENTION_DAYS: "30"                     # Tage mit Rohdaten, Tageswerte bleiben 400 Tage
      TZ: Europe/Berlin                        # Tagesgrenzen der Statistik
    volumes:
      - pk95uptime-data:/data
    # Ping ohne Root: ICMP-Datagramm-Sockets, dazu nur NET_RAW als einzige Capability.
    sysctls:
      net.ipv4.ping_group_range: "0 2147483647"
    cap_drop:
      - ALL
    cap_add:
      - NET_RAW

  caddy:
    image: caddy:2-alpine
    restart: unless-stopped
    depends_on:
      pk95uptime:
        condition: service_healthy
    ports:
      - "80:80"
      - "443:443"
      - "443:443/udp"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config

volumes:
  pk95uptime-data:
  caddy_data:
  caddy_config:
```

`Caddyfile`:

```caddyfile
uptime.example.com {
	# Compression would buffer the live event stream.
	@compressible not path /api/events
	encode @compressible zstd gzip

	reverse_proxy pk95uptime:3001
}
```

Ersetze `uptime.example.com` an beiden Stellen durch deine Domain.

**Erster Start:**

```sh
docker compose up -d
docker compose logs pk95uptime | grep Setup-Token
```

Beim ersten Start gibt es noch keinen Administrator. Uptime schreibt deshalb einen Einmal-Token ins Log, damit niemand
sonst eine frische Instanz übernehmen kann. Öffne `https://uptime.example.com`, gib auf der Anmeldeseite den Token ein und lege Benutzername
und Passwort an (mindestens 10 Zeichen). Danach ist die Einrichtung dauerhaft gesperrt. Bei jedem Neustart ohne
Administrator entsteht ein neuer Token.

**Statusseiten auf eigener Domain (optional):** Setze in `compose.yaml` unter `environment` zusätzlich
`PUBLIC_PORT: "3002"` und ergänze das `Caddyfile` um einen zweiten Block:

```caddyfile
status.example.com {
	reverse_proxy pk95uptime:3002
}
```

Über `status.example.com` sind dann nur die Statusseiten erreichbar, etwa `https://status.example.com/status/<adresse>`.
Ohne diesen Schritt liegen sie unter `https://uptime.example.com/status/<adresse>`.

**Passkeys und „Angemeldet bleiben“:** Passkeys gibt es nur, wenn `PK95_UI_URL` gesetzt ist: die Adresse, unter der du
die Oberfläche im Browser öffnest, mit `https://`, etwa `https://uptime.example.com`. Meist ist das derselbe Wert wie
`PUBLIC_URL`; Uptime liest für Passkeys aber nur `PK95_UI_URL`. Ein Passkey gilt nur für diese Domain: Ändert sie sich,
legst du die Passkeys neu an. Ohne die Variable (oder mit `http://`) antworten alle Passkey-Pfade mit 404, die Anmeldeseite
zeigt dann nur Benutzername und Passwort. Passkeys legst du nach der Anmeldung unter „Passkeys“ im Benutzermenü an
(`/account`). Dafür fragt Uptime einmal dein Passwort ab, wenn du es nicht in den letzten 15 Minuten eingegeben hast.
Das Passwort bleibt als Ersatz gültig. Mit „Angemeldet bleiben“ gilt die Sitzung 30 Tage ab der letzten Nutzung, ohne
endet sie mit dem Browser oder nach 12 Stunden ohne Nutzung. Unter PK95 Core und auf dem Port für die Statusseiten gibt
es keine Passkeys.

**Daten:** Alles liegt im Volume `pk95uptime-data` unter `/data`, die Datenbank ist `/data/uptime.db`. Dort liegen auch
die Passkeys (nur die öffentlichen Schlüssel).

**Update:** Trage in `compose.yaml` die neue Version aus den
[Releases](https://github.com/PhilippKuhlmann/pk95uptime/releases) ein und starte neu. Die Datenbank wird beim Start
automatisch migriert.

```sh
docker compose pull && docker compose up -d
```

**Backup:** Dienst stoppen, Volume sichern, wieder starten. Die Befehle und was ein Backup enthält stehen in
[docs/BETRIEB.md → Sicherung mit Docker](docs/BETRIEB.md#sicherung-mit-docker).

Weitere Wege und Themen in [docs/BETRIEB.md](docs/BETRIEB.md):

- [Aus dem Quellcode bauen](docs/BETRIEB.md#aus-dem-quellcode-mit-docker-compose)
- [Ohne Docker als systemd-Dienst](docs/BETRIEB.md#ohne-docker-als-systemd-dienst), etwa hinter einem vorhandenen
  Reverse Proxy
- [Ping-Rechte](docs/BETRIEB.md#ping-rechte)
- [IPv6 und das Rate-Limit](docs/BETRIEB.md#ipv6-und-das-rate-limit-prüfen)
- [Den Monitor von außen überwachen](docs/BETRIEB.md#den-monitor-von-außen-überwachen)
- [Push-Monitore](docs/BETRIEB.md#push-monitore) für Cronjobs

## Demo

Zum Ausprobieren ohne Einrichtung:

```bash
docker run --rm -p 3001:3001 -e PK95_DEMO=1 ghcr.io/philippkuhlmann/pk95-uptime:1.9.0
```

Dann <http://localhost:3001> öffnen und mit Benutzer `demo` und Passwort `pk95-demo-2026` anmelden; die Login-Seite zeigt
beides an. Die Demo zeigt die Beispiele aus PK95 Core: Monitore der Muster GmbH mit 90 Tagen Verlauf, Vorfällen und zwei
Statusseiten, eine davon öffentlich unter `/status/muster-gmbh`. Der Verlauf läuft mit erfundenen Antwortzeiten weiter.

- Es verlässt nichts den Container: keine echten Prüfungen, keine Benachrichtigungen. Die Adressen sind
  Beispiele (das LAN `192.168.10.0/24` der Muster GmbH, `*.muster.example`, `198.51.100.0/24`). Der öffentliche Resolver
  `1.1.1.1` wird nur angezeigt, nie angefragt.
- Die Demo ist schreibgeschützt: Alles lässt sich ansehen, durchsuchen und öffnen, auch die Formulare. Speichern, Ändern
  und Löschen ist gesperrt und meldet „In der Demo nicht möglich.“ Das gilt für Monitore, Statusseiten, Kanäle,
  Push-URLs, Passwort und Passkeys. So kann niemand eigene Texte auf eine öffentliche Statusseite bringen.
- „Testen“ im Monitor-Formular und „Jetzt prüfen“ zeigen ein erfundenes Ergebnis, ohne etwas zu speichern. Das
  Anmelde-Limit gilt auch hier.
- Die Daten liegen in einem temporären Ordner, nie in `/data`, und sind bei jedem Start frisch.

## Konfiguration

| Variable | Standard | Bedeutung |
| --- | --- | --- |
| `PORT` | `3001` | Port für Verwaltung, API, Push und PK95 Core |
| `PUBLIC_PORT` | leer | Zweiter Port nur für die öffentlichen Statusseiten, z. B. `3002`. Leer heißt aus, gleich `PORT` ist ein Fehler |
| `HOST` | `0.0.0.0` | Adresse, an die beide Ports binden |
| `DATA_DIR` | `./data`, im Image `/data` | Ablage der SQLite-Datenbank |
| `PUBLIC_URL` | leer | Öffentliche URL von `PORT`, Basis der Push-URLs. Mit `https://` erhalten Cookies das Attribut `Secure` |
| `PK95_UI_URL` | leer | Adresse der eigenständigen Oberfläche mit `https://`, z. B. `https://uptime.example.com`. Schaltet Passkeys ein, meist gleich `PUBLIC_URL`. Leer oder `http://` heißt: keine Passkeys |
| `TRUST_PROXY` | leer | `1` wertet `X-Forwarded-For` aus. Nur hinter einem eigenen Proxy setzen, sonst lässt sich das Rate-Limit umgehen |
| `RETENTION_DAYS` | `30` | Aufbewahrung der Rohdaten in Tagen (1 bis 3650) |
| `TZ` | Systemzeit | Bestimmt die Tagesgrenzen der Statistik |
| `PK95_CORE_MODE`, `PK95_CORE_URL`, `PK95_CORE_TOKEN` | leer | Setzt PK95 Core selbst. `PK95_CORE_MODE=1` schaltet den Core-Modus ein |
| `PK95_DEMO` | leer | `1`, `true`, `yes` oder `on` startet die [Demo](#demo) mit Beispieldaten. Unter Core ohne Wirkung |

## Entwicklung

Der Server ist in Go geschrieben, die Oberfläche in React. Voraussetzung sind Go ab 1.26 und Node.js 26; das fertige
Programm enthält die Oberfläche und braucht kein Node.js.

```sh
npm install
DATA_DIR=./data go run .      # Server auf Port 3001, Setup-Token im Log
npm run dev:web               # Oberfläche auf Port 5173
go test ./...
npm test && npm run typecheck # Oberfläche
```

Mehr zu Build, Releases und Tests in [docs/ENTWICKLUNG.md](docs/ENTWICKLUNG.md), die Spezifikation in
[docs/SPEC.md](docs/SPEC.md).

## Lizenz

PK95 Uptime ist freie Software unter der [GNU Affero General Public License, Version 3](LICENSE)
(AGPL-3.0-only), Copyright © 2026 Philipp Kuhlmann. Du darfst es nutzen, ändern und weitergeben. Gibst du es weiter
oder bietest du eine geänderte Version über ein Netzwerk an, gehört der Quellcode unter derselben Lizenz dazu.
Mitgelieferte Bibliotheken, Schriften und Daten behalten ihre eigenen Lizenzen.
