import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { before, describe, test } from 'node:test';
import { formatPercent, formatShortDateTime, formatSpan } from '../web/src/lib/format.ts';
import { statusPageSchema } from './schemas.ts';

const NBSP = ' ';

describe('formatPercent', () => {
  test('shows what the server sent, without losing a hundredth to floating point', () => {
    assert.equal(formatPercent(81.85), `81,85${NBSP}%`);
    assert.equal(formatPercent(0.57), `0,57${NBSP}%`);
    for (let hundredths = 0; hundredths < 10_000; hundredths += 1) {
      const whole = Math.floor(hundredths / 100);
      const fraction = String(hundredths % 100).padStart(2, '0');
      assert.equal(formatPercent(hundredths / 100), `${whole},${fraction}${NBSP}%`);
    }
  });

  test('is 100 only when exact, and a dash without data', () => {
    assert.equal(formatPercent(100), `100${NBSP}%`);
    assert.equal(formatPercent(99.99), `99,99${NBSP}%`);
    assert.equal(formatPercent(99.999), `99,99${NBSP}%`);
    assert.equal(formatPercent(null), '–');
  });
});

describe('formatShortDateTime', () => {
  test('fits a narrow column', () => {
    assert.equal(formatShortDateTime(new Date(2026, 10, 7, 13, 4).getTime()), '07.11., 13:04');
  });
});

describe('formatSpan', () => {
  const at = (day: number, hour: number) => new Date(2026, 10, day, hour).getTime();
  test('a day shows its date, hours show the span', () => {
    assert.equal(formatSpan(at(8, 0), at(9, 0)), '8. Nov. 2026');
    assert.equal(formatSpan(at(8, 14), at(8, 15)), `8. Nov., 14–15${NBSP}Uhr`);
    assert.equal(formatSpan(at(8, 18), at(9, 0)), `8. Nov., 18–24${NBSP}Uhr`);
    assert.equal(formatSpan(at(8, 0), at(8, 6)), `8. Nov., 00–06${NBSP}Uhr`);
  });
});

describe('parseRoute', () => {
  let parseRoute: typeof import('../web/src/admin/router.ts').parseRoute;

  before(async () => {
    // The router registers its history listener on import.
    Object.assign(globalThis, { window: { addEventListener() {}, removeEventListener() {}, location: { pathname: '/' } } });
    ({ parseRoute } = await import('../web/src/admin/router.ts'));
  });

  test('treats a malformed escape as an unknown page instead of throwing', () => {
    assert.deepEqual(parseRoute('/monitors/%E0%A4%A'), { name: 'not-found' });
    assert.deepEqual(parseRoute('/monitors/%'), { name: 'not-found' });
  });

  test('still decodes a valid id', () => {
    assert.deepEqual(parseRoute('/monitors/a%20b'), { name: 'monitor', id: 'a b' });
    assert.deepEqual(parseRoute('/monitors/abc/'), { name: 'monitor', id: 'abc' });
  });

  test('status pages: the list, one page, and the old single address', () => {
    assert.deepEqual(parseRoute('/login'), { name: 'login' });
    assert.deepEqual(parseRoute('/login/'), { name: 'login' });
    assert.deepEqual(parseRoute('/account'), { name: 'account' });
    assert.deepEqual(parseRoute('/account/passkeys'), { name: 'not-found' });
    assert.deepEqual(parseRoute('/status-pages'), { name: 'status-pages' });
    assert.deepEqual(parseRoute('/status-page'), { name: 'status-pages' });
    assert.deepEqual(parseRoute('/status-pages/abc'), { name: 'status-page', id: 'abc' });
    assert.deepEqual(parseRoute('/status-pages/%'), { name: 'not-found' });
  });
});

describe('status page schema', () => {
  test('names the field as the form labels it', () => {
    const result = statusPageSchema.safeParse({ slug: 'status', enabled: true, title: 'T', description: '', range: '90d', monitors: [{ monitorId: 'm', publicName: ' ', group: '' }] });
    assert.equal(result.success, false);
    assert.equal(result.error?.issues[0]?.message, 'Bitte einen Anzeigenamen angeben');
  });
});

describe('login page', () => {
  const root = join(import.meta.dirname, '../web/src');
  const login = readFileSync(join(root, 'admin/Login.tsx'), 'utf8');

  test('the passkey is offered only by the button below the form, not in the user name field (UI kit v1.38.3)', () => {
    const field = /<TextInput\s+id="username"[\s\S]*?\/>/.exec(login)?.[0];
    assert.ok(field, 'the user name field exists');
    assert.match(field, /autoComplete="username"/);
    assert.doesNotMatch(field, /webauthn/i);
    for (const attribute of login.match(/autoComplete=[^\n]*/g) ?? []) assert.doesNotMatch(attribute, /webauthn/i, 'no field of the page offers a passkey');
    assert.match(login, /Mit Passkey anmelden/);
  });

  test('no conditional UI anywhere in the interface', () => {
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((file) => /\.(ts|tsx)$/.test(file));
    for (const file of files) {
      const source = readFileSync(join(root, file), 'utf8');
      assert.doesNotMatch(source, /useBrowserAutofill|browserSupportsWebAuthnAutofill/, file);
    }
  });
});

describe('explainPasskeyError', () => {
  test('a 403 with a reason shows it, without one the session has expired (UI kit v1.40.1)', async () => {
    const { explainPasskeyError, PasskeyHttpError } = await import('../web/src/lib/passkeys.ts');
    assert.equal(explainPasskeyError(new PasskeyHttpError(403, 'In der Demo nicht möglich.'), ''), 'In der Demo nicht möglich.');
    for (const status of [401, 403]) assert.match(explainPasskeyError(new PasskeyHttpError(status, ''), ''), /^Die Sitzung ist abgelaufen/);
  });
});
