import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { percent } from './format.ts';

describe('percent', () => {
  test('is exactly 100 only when nothing failed', () => {
    assert.equal(percent(5, 5), 100);
    assert.equal(percent(1_000_000, 1_000_000), 100);
    assert.equal(percent(999_999, 1_000_000), 99.99);
    assert.equal(percent(99_999, 100_000), 99.99);
    assert.equal(percent(9_999_999_999, 10_000_000_000), 99.99);
  });

  test('rounds down, never up', () => {
    assert.equal(percent(2, 3), 66.66);
    assert.equal(percent(9_998, 10_000), 99.98);
    assert.equal(percent(19_997, 20_000), 99.98);
  });

  test('keeps exact values exact', () => {
    for (let good = 0; good <= 100; good++) assert.equal(percent(good, 100), good);
    for (let hundredths = 0; hundredths <= 10_000; hundredths++) {
      assert.equal(percent(hundredths, 10_000), hundredths / 100);
    }
  });

  test('a single failure always shows, however long the window', () => {
    for (let total = 2; total <= 5000; total += 7) {
      assert.ok((percent(total - 1, total) as number) < 100, String(total));
    }
  });

  test('has no value without data', () => {
    assert.equal(percent(0, 0), null);
    assert.equal(percent(0, 3), 0);
  });
});
