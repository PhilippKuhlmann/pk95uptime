# PK95 UI-Kit (vendored)

Copied from PK95 Core **v1.42.1**, `ui-kit/` (the animated drawing on the login page):

| Here | From Core |
|---|---|
| `theme.css` | `ui-kit/src/theme.css` (colours, radii, component classes) |
| `fonts.css`, `fonts/` | `ui-kit/src/fonts.css`, `ui-kit/dist/fonts/` (Space Grotesk) |
| `icons.json` | `ui-kit/dist/icons.json` (Heroicons outline, `name → path`) |
| `../../public/ui/theme.js` | `ui-kit/dist/theme.js` (light/dark before the page draws) |
| `../../public/ui/logos/uptime.svg` | `ui-kit/dist/logos/uptime.svg` |
| `../../public/ui/` (all of it) | `ui-kit/dist/` complete (`pk95.css`, `pk95.js`, `icons.svg`, fonts, logos), copied as is. Of `plans/` only the two drawings of this app |
| `../../public/ui/plans/uptime.svg`, `uptime-dark.svg` | `ui-kit/dist/plans/`: the drawing next to the login card, two `<img>` in `../admin/Login.tsx` as in `templates/login.html` |
| `DemoBanner` in `../kit/Layout.tsx`, `data-demo-login` in `../admin/Login.tsx` | the PK95:DEMO blocks of `templates/layout.html` and `templates/login.html`: same text and classes |
| `../lib/passkeys.ts`, `../admin/pages/Account.tsx`, passkey block in `../admin/Login.tsx` | `ui-kit/src/passkeys.js`, `templates/account.html`, `templates/login.html`: same paths, texts and 423 sequence, rebuilt in React |

`web/src/styles/app.css` builds the stylesheet with Tailwind 4 from `theme.css` (the way the kit's
README describes for apps that need their own classes). The components of
`ui-kit/templates/components.html` are rebuilt as React components in `web/src/kit/`, with the same
classes; `pk95.js` (Alpine) is not used.

To update, copy the files again from a newer Core tag and compare the templates with `web/src/kit/`:

```bash
git -C ~/code/PK95Core archive vX.Y.Z ui-kit | tar -x -C /tmp/pk95-ui-kit
```
