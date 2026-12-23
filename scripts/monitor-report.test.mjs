import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { finalReport } from './monitor-report.mjs';

const runUrl = 'https://github.com/example/repo/actions/runs/1';
const base = { name: 'Live checks', status: 'success', statusIsResult: false, runUrl };
const failing = { ok: false, title: 'Live checks are failing', body: 'dns failed' };
const passing = { ok: true, title: 'Live checks are failing', body: 'all passed' };

test('keeps a failing report and adds the run URL', () => {
  const report = finalReport(failing, { ...base, status: 'failure' });
  assert.equal(report.title, failing.title);
  assert.equal(report.ok, false);
  assert.ok(report.body.startsWith('dns failed') && report.body.includes(runUrl));
});

test('keeps a passing report from a job that passed', () => {
  assert.deepEqual(finalReport(passing, base), passing);
});

test('a missing or malformed report is a failure of the monitor, even when the job passed', () => {
  for (const existing of [null, {}, 'text', { ok: true }]) {
    const report = finalReport(existing, base);
    assert.equal(report.ok, false);
    assert.match(report.title, /monitor itself did not finish/);
    assert.ok(report.body.includes(runUrl));
  }
});

test('a passing report from a job that failed does not count as a pass', () => {
  for (const status of ['failure', 'cancelled']) {
    assert.equal(finalReport(passing, { ...base, status }).ok, false);
  }
});

test('a monitor without its own report takes the job status', () => {
  const options = { ...base, name: 'macOS checks', statusIsResult: true };
  assert.equal(finalReport(null, options).ok, true);
  for (const status of ['failure', 'cancelled', 'skipped']) {
    const report = finalReport(null, { ...options, status });
    assert.equal(report.ok, false);
    assert.ok(report.body.includes(status) && report.body.includes(runUrl));
  }
});

test('a cancelled monitor did not finish, whichever way it reports', () => {
  for (const statusIsResult of [true, false]) {
    const report = finalReport(null, { ...base, status: 'cancelled', statusIsResult });
    assert.equal(report.ok, false);
    assert.match(report.title, /monitor itself did not finish/);
  }
  const failed = finalReport(null, { ...base, status: 'failure', statusIsResult: true });
  assert.equal(failed.title, 'Live checks failed');
});

test('the command replaces a truncated report file', () => {
  const directory = mkdtempSync(join(tmpdir(), 'aid-monitor-'));
  try {
    const file = join(directory, 'report.json');
    writeFileSync(file, '{ "ok": tr');
    execFileSync(process.execPath, [
      resolve(import.meta.dirname, 'monitor-report.mjs'),
      '--report', file, '--name', 'Live checks', '--status', 'failure',
    ]);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).ok, false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
