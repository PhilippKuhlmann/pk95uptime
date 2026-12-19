import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer, type ViteDevServer } from 'vite';

/*
 * The login page with the drawing of the UI kit (ui-kit/README.md → "The drawing on the login
 * page"): the page is rendered for real.
 */

const web = join(import.meta.dirname, '..');
type Props = { setupRequired: boolean; version: string; demo?: boolean; onAuthenticated: () => void };

describe('the drawing on the login page', () => {
  let render: (props?: Partial<Props>) => string;
  let vite: ViteDevServer;

  before(async () => {
    // ThemeToggle reads the theme from the document while it renders.
    Object.assign(globalThis, {
      document: { documentElement: { classList: { contains: () => false } }, addEventListener() {}, removeEventListener() {} },
    });
    vite = await createServer({ configFile: false, root: web, appType: 'custom', logLevel: 'error', server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true } });
    const { LoginPage } = (await vite.ssrLoadModule('/src/admin/Login.tsx')) as { LoginPage: ComponentType<Props> };
    render = (props = {}) => renderToStaticMarkup(createElement(LoginPage, { setupRequired: false, version: '0.0.0', onAuthenticated: () => undefined, ...props }));
  });
  after(() => vite.close());

  const drawings = (html: string): string[] => html.match(/<img[^>]*\/ui\/plans\/[^>]*>/g) ?? [];
  const source = (img: string): string => /src="([^"]+)"/.exec(img)?.[1] ?? '';

  test('the page holds both drawings, hidden below 1024 px, one for each theme', () => {
    const images = drawings(render());
    assert.deepEqual(images.map(source), ['/ui/plans/uptime.svg', '/ui/plans/uptime-dark.svg']);
    for (const image of images) {
      assert.match(image, /alt=""/);
      assert.match(image, /class="[^"]*(?<![\w:])hidden(?![\w-])/);
    }
    assert.match(images[0] ?? '', /lg:block lg:dark:hidden/);
    assert.match(images[1] ?? '', /lg:dark:block/);
  });

  test('the demo hint and the form stay in the card, the drawing comes after it', () => {
    const html = render({ demo: true });
    assert.match(html, /data-demo-login/);
    for (const part of ['data-demo-login', 'id="username"', 'id="password"', 'id="remember_me"']) assert.ok(html.indexOf(part) > 0 && html.indexOf(part) < html.indexOf('</main>'), part);
    assert.ok(html.indexOf('/ui/plans/') > html.indexOf('</main>'));
    assert.doesNotMatch(render(), /data-demo-login/);
  });

  test('only the drawings of this app ship', () => {
    assert.deepEqual(readdirSync(join(web, 'public/ui/plans')).sort(), ['uptime-dark.svg', 'uptime.svg']);
  });
});
