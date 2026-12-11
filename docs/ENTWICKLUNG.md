# PK95 Uptime: Entwicklung

Die Spezifikation steht in [SPEC.md](SPEC.md), der Vertrag zwischen Server und Oberfläche in `shared/api.ts`.

## Lokal starten

Voraussetzung ist Node 26.

```sh
npm install
DATA_DIR=./data npm run dev   # Server auf Port 3001, Setup-Token im Log
npm run dev:web               # Oberfläche auf Port 5173, leitet /api an Port 3001 weiter
npm test
npm run typecheck
npm run build                 # Oberfläche nach dist/web, dazu dist/web/.vite/manifest.json
```

Die Tests erzeugen ihre Testzertifikate zur Laufzeit und brauchen dafür `openssl` im `PATH`.

Mit `PUBLIC_PORT=3002` läuft zusätzlich der Port nur für die Statusseiten. Er liefert die Dateien der Oberfläche nur aus,
wenn `npm run build` das Manifest erzeugt hat.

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
