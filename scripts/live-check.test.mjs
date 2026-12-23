import assert from 'node:assert/strict';
import test from 'node:test';
import { runProbes, toReport } from './live-check.mjs';

const noSleep = async () => {};

test('a probe that fails once and then passes is ok after 2 attempts', async () => {
  let calls = 0;
  const [result] = await runProbes(
    [{ name: 'flaky', run: async () => { calls += 1; if (calls === 1) throw new Error('boom'); } }],
    { sleep: noSleep },
  );
  assert.deepEqual(result, { name: 'flaky', ok: true, attempts: 2, error: null });
});

test('a probe that always fails reports 3 attempts and the last error', async () => {
  let calls = 0;
  const delays = [];
  const [result] = await runProbes(
    [{ name: 'down', run: async () => { calls += 1; throw new Error(`failure ${calls}`); } }],
    { delayMs: 25, sleep: async (ms) => { delays.push(ms); } },
  );
  assert.equal(result.ok, false);
  assert.equal(result.attempts, 3);
  assert.equal(result.error, 'failure 3');
  assert.deepEqual(delays, [25, 25]);
});

test("one probe's failure does not stop the others", async () => {
  const results = await runProbes(
    [
      { name: 'first', run: async () => { throw new Error('nope'); } },
      { name: 'second', run: async () => {} },
    ],
    { attempts: 1, sleep: noSleep },
  );
  assert.deepEqual(results.map((result) => [result.name, result.ok]), [['first', false], ['second', true]]);
});

test('the report body names each failed probe and its error', () => {
  const report = toReport([
    { name: 'dns example', ok: false, attempts: 3, error: 'no record' },
    { name: 'fine', ok: true, attempts: 1, error: null },
    { name: 'doctor example', ok: false, attempts: 3, error: 'exit 1' },
  ]);
  assert.equal(report.ok, false);
  assert.equal(report.title, 'Live checks are failing');
  assert.match(report.body, /dns example.*no record/);
  assert.match(report.body, /doctor example.*exit 1/);
  assert.doesNotMatch(report.body, /fine/);
});

test('the report is ok when every probe passed', () => {
  const report = toReport([{ name: 'fine', ok: true, attempts: 1, error: null }]);
  assert.equal(report.ok, true);
  assert.equal(report.title, 'Live checks are failing');
});
