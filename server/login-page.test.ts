import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { before, describe, test } from 'node:test';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { atEnd, startServer, type TestServer } from './test-helpers.ts';

/*
 * The login page with the drawing of the UI kit (ui-kit/README.md → "The drawing on the login
 * page"): the page is rendered for real, and the files it names are fetched without a login.
 */

const web = join(import.meta.dirname, '..', 'web');
type Props = { setupRequired: boolean; version: string; demo?: boolean; onAuthenticated: () => void };

describe('the drawing on the login page', () => {
  let render: (props?: Partial<Props>) => string;
  let server: TestServer;

  before(async () => {
    // ThemeToggle reads the theme from the document while it renders.
    Object.assign(globalThis, {
      document: { documentElement: { classList: { contains: () => false } }, addEventListener() {}, removeEventListener() {} },
    });
    const vite = await createServer({ configFile: false, root: web, appType: 'custom', logLevel: 'error', server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true } });
    atEnd(() => vite.close());
    const { LoginPage } = (await vite.ssrLoadModule('/src/admin/Login.tsx')) as { LoginPage: ComponentType<Props> };
    render = (props = {}) => renderToStaticMarkup(createElement(LoginPage, { setupRequired: false, version: '0.0.0', onAuthenticated: () => undefined, ...props }));
    server = await startServer({ config: { webRoot: join(web, 'public') }, startScheduler: false, publicPort: true });
  });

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

  test('both files are served without a login, as SVG and unchanged', async () => {
    for (const path of drawings(render()).map(source)) {
      const response = await fetch(server.url + path);
      assert.equal(response.status, 200, path);
      assert.match(response.headers.get('content-type') ?? '', /^image\/svg\+xml(;|$)/, path);
      assert.match(response.headers.get('content-security-policy') ?? '', /img-src 'self' data:;/, 'the policy needs no exception');
      assert.equal(await response.text(), readFileSync(join(web, 'public', path), 'utf8'), path);
      // There is no login page on the public port.
      assert.equal((await fetch(server.publicUrl + path)).status, 404, path);
    }
  });

  test('only the drawings of this app ship', () => {
    assert.deepEqual(readdirSync(join(web, 'public/ui/plans')).sort(), ['uptime-dark.svg', 'uptime.svg']);
  });
});
