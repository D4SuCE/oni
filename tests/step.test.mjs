import test from 'node:test';
import assert from 'node:assert/strict';
import { steps } from './step.mjs';

test('report missing prerequisites separately from passes', async () => {
  const counts = steps({ suite: 'sample' });
  await counts.step('ok', async () => {});
  await counts.step('disk', async () => ({ skip: 'Disk not connected' }));
  await counts.step('partial', async () => ({ partial: 'no test files' }));
  assert.deepEqual(counts.totals(), { passed: 1, failed: 0, skipped: 1, partial: 1, filtered: 0 });
});

test('a selector that only ran setup must not pass', async (t) => {
  const suite = steps({ suite: 'filtered', filter: true, pattern: 'typo' });
  await suite.step('init', async () => {}, { always: true });
  await suite.step('check', async () => {});
  const error = t.mock.method(console, 'error', () => {});
  assert.equal(suite.summary(), 1);
  assert.match(error.mock.calls[0].arguments[0], /matched no scenarios/);
});
