import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { findOpenIssue, marker, planAction } from './report-issue.mjs';

const run = promisify(execFile);
const script = join(import.meta.dirname, 'report-issue.mjs');

const failing = { ok: false, title: 'Live checks are failing', body: 'probe a: timeout' };
const passing = { ok: true, title: 'Live checks are failing', body: 'all good' };
const open = { number: 7 };

test('planAction covers all four outcomes', () => {
  assert.equal(planAction(failing, null), 'create');
  assert.equal(planAction(failing, open), 'update');
  assert.equal(planAction(passing, open), 'close');
  assert.equal(planAction(passing, null), 'none');
  assert.equal(planAction(passing, undefined), 'none');
});

test('findOpenIssue needs the marker and the bot as author', () => {
  const tagged = `${marker('live-check')}\nbody`;
  const issues = [
    { number: 1, body: tagged, author: { login: 'someone' } },
    { number: 2, body: 'no marker', author: { login: 'github-actions[bot]', is_bot: true } },
    { number: 4, body: `${marker('other')}\nbody`, author: { login: 'github-actions[bot]', is_bot: true } },
    { number: 5, body: tagged, author: { login: 'github-actions[bot]', is_bot: true } },
    { number: 3, body: tagged, author: { login: 'app/github-actions', is_bot: true } },
    // A human whose login is the bot's login is not the bot.
    { number: 0, body: tagged, author: { login: 'github-actions[bot]', is_bot: false } },
    { number: -1, body: tagged, author: { login: 'github-actions[bot]' } },
  ];
  assert.equal(findOpenIssue(issues, 'live-check').number, 3);
  assert.equal(findOpenIssue(issues.slice(0, 2), 'live-check'), null);
});

// A fake gh that records every call and every body file it was given.
function fakeGh(issues) {
  const dir = mkdtempSync(join(tmpdir(), 'aid-fake-gh-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const log = join(dir, 'calls.jsonl');
  writeFileSync(join(dir, 'issues.json'), JSON.stringify(issues));
  writeFileSync(
    join(bin, 'gh'),
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const i = args.indexOf('--body-file');
const body = i === -1 ? null : fs.readFileSync(args[i + 1] === '-' ? 0 : args[i + 1], 'utf8');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, body }) + '\\n');
if (args[0] === 'issue' && args[1] === 'list') process.stdout.write(fs.readFileSync(${JSON.stringify(join(dir, 'issues.json'))}, 'utf8'));
if (args[0] === 'issue' && args[1] === 'create') process.stdout.write('https://example.com/issues/9\\n');
`,
  );
  chmodSync(join(bin, 'gh'), 0o755);
  return {
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
    calls: () =>
      readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

async function report(issues, payload, label = 'live-check') {
  const gh = fakeGh(issues);
  const file = join(mkdtempSync(join(tmpdir(), 'aid-report-')), 'report.json');
  writeFileSync(file, JSON.stringify(payload));
  try {
    await run(process.execPath, [script, '--report', file, '--label', label], { env: gh.env });
    return gh.calls();
  } finally {
    gh.cleanup();
    rmSync(file, { force: true });
  }
}

const botIssue = {
  number: 7,
  body: `${marker('live-check')}\nold`,
  author: { login: 'github-actions[bot]', is_bot: true },
};

test('failing report with no open issue creates one, with marker, label and body from a file', async () => {
  const hostile = { ...failing, body: 'x; $(touch /tmp/pwned) `id` <!-- aid-monitor:live-check -->' };
  const calls = await report([], hostile);
  const create = calls.find((call) => call.args[0] === 'issue' && call.args[1] === 'create');
  assert.ok(create);
  assert.ok(create.args.includes('--label') && create.args.includes('live-check'));
  assert.ok(create.body.startsWith(marker('live-check')));
  assert.ok(create.body.includes('$(touch /tmp/pwned)'));
  // The hostile text did not add a second marker.
  assert.equal(create.body.split(marker('live-check')).length, 2);
  assert.ok(create.args.every((arg) => !arg.includes('$(touch')));
});

test('failing report with an open issue updates its body and does not create', async () => {
  const calls = await report([botIssue], failing);
  const edit = calls.find((call) => call.args[0] === 'issue' && call.args[1] === 'edit');
  assert.ok(edit);
  assert.equal(edit.args[2], '7');
  assert.ok(edit.body.includes('probe a: timeout'));
  assert.ok(!calls.some((call) => call.args[1] === 'create'));
});

test('passing report with an open issue comments, then closes it', async () => {
  const calls = await report([botIssue], passing);
  const kinds = calls.map((call) => call.args.slice(0, 2).join(' '));
  assert.ok(kinds.indexOf('issue comment') !== -1);
  assert.ok(kinds.indexOf('issue close') > kinds.indexOf('issue comment'));
});

test('passing report with nothing open does nothing but look', async () => {
  const calls = await report([], passing);
  assert.deepEqual(calls.map((call) => call.args.slice(0, 2).join(' ')), ['issue list']);
});

test('an issue by someone else with the marker is ignored', async () => {
  const spoof = { ...botIssue, author: { login: 'mallory', is_bot: false } };
  const calls = await report([spoof], failing);
  assert.ok(calls.some((call) => call.args[1] === 'create'));
  assert.ok(!calls.some((call) => call.args[1] === 'edit'));
});

test('rejects a malformed report and an unsafe label before calling gh', async () => {
  await assert.rejects(report([], { ok: 'yes', title: 't', body: 'b' }));
  await assert.rejects(report([], failing, '--web'));
  await assert.rejects(report([], failing, 'a b'));
});
