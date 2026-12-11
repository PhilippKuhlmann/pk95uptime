# PK95 UI-Kit (vendored)

Copied from PK95 Core **v1.35.0**, `ui-kit/`:

| Here | From Core |
|---|---|
| `theme.css` | `ui-kit/src/theme.css` (colours, radii, component classes) |
| `fonts.css`, `fonts/` | `ui-kit/src/fonts.css`, `ui-kit/dist/fonts/` (Space Grotesk) |
| `icons.json` | `ui-kit/dist/icons.json` (Heroicons outline, `name → path`) |
| `../../public/ui/theme.js` | `ui-kit/dist/theme.js` (light/dark before the page draws) |
| `../../public/ui/logos/uptime.svg` | `ui-kit/dist/logos/uptime.svg` |

`web/src/styles/app.css` builds the stylesheet with Tailwind 4 from `theme.css` (the way the kit's
README describes for apps that need their own classes). The components of
`ui-kit/templates/components.html` are rebuilt as React components in `web/src/kit/`, with the same
classes; `pk95.js` (Alpine) is not used.

To update, copy the files again from a newer Core tag and compare the templates with `web/src/kit/`:

```bash
git -C ~/code/PK95Core archive vX.Y.Z ui-kit | tar -x -C /tmp/pk95-ui-kit
```
