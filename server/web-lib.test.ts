import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { formatPercent, formatShortDateTime } from '../web/src/lib/format.ts';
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
});

describe('status page schema', () => {
  test('names the field as the form labels it', () => {
    const result = statusPageSchema.safeParse({ enabled: true, title: 'T', description: '', monitors: [{ monitorId: 'm', publicName: ' ', group: '' }] });
    assert.equal(result.success, false);
    assert.equal(result.error?.issues[0]?.message, 'Bitte einen Anzeigenamen angeben');
  });
});
