#!/usr/bin/env node
// Keeps one GitHub issue in step with a monitor report.
//
//   node scripts/report-issue.mjs --report <file> --label <label>
//
// The report is { ok, title, body }. Failing and no open issue: create one.
// Failing and one open: update its body. Passing and one open: comment, close.
// The issue is found by its label plus a hidden marker, and only counts when the
// GitHub Actions bot wrote it. Report text is untrusted: it is passed to `gh`
// through a file, never through a shell or an argument.
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);

const BOT_LOGINS = new Set(['github-actions[bot]', 'github-actions', 'app/github-actions']);
const MAX_BODY = 60000;
const MAX_TITLE = 200;

export function marker(label) {
  return `<!-- aid-monitor:${label} -->`;
}

export function checkLabel(label) {
  if (typeof label !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,49}$/.test(label) || label.includes('--')) {
    throw new Error('--label must be 1-50 characters of letters, digits, ".", "_", ":" or "-"');
  }
  return label;
}

export function checkReport(report) {
  if (
    report === null ||
    typeof report !== 'object' ||
    typeof report.ok !== 'boolean' ||
    typeof report.title !== 'string' ||
    typeof report.body !== 'string' ||
    report.title.trim() === ''
  ) {
    throw new Error('report must be { "ok": boolean, "title": string, "body": string }');
  }
  return report;
}

/** What to do given the report and the open issue (or null). */
export function planAction(report, openIssue) {
  if (!report.ok) return openIssue ? 'update' : 'create';
  return openIssue ? 'close' : 'none';
}

/** The oldest open issue carrying the marker and written by the Actions bot. */
export function findOpenIssue(issues, label) {
  const tag = marker(label);
  const matches = (issues ?? [])
    .filter(
      (issue) =>
        typeof issue?.body === 'string' &&
        issue.body.includes(tag) &&
        issue?.author?.is_bot === true &&
        BOT_LOGINS.has(issue?.author?.login),
    )
    .sort((a, b) => a.number - b.number);
  return matches[0] ?? null;
}

function issueBody(report, label) {
  // Report text must not be able to forge a marker or hide in an HTML comment.
  const safe = report.body.replaceAll('<!--', '&lt;!--').slice(0, MAX_BODY);
  return `${marker(label)}\n${safe}\n`;
}

function issueTitle(report) {
  return report.title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE);
}

async function defaultGh(args) {
  const { stdout } = await run('gh', args, { maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

export async function reportIssue(report, label, gh = defaultGh) {
  checkReport(report);
  checkLabel(label);
  const listing = await gh([
    'issue',
    'list',
    '--label',
    label,
    '--state',
    'open',
    '--limit',
    '100',
    '--json',
    'number,body,author',
  ]);
  const open = findOpenIssue(JSON.parse(listing || '[]'), label);
  const action = planAction(report, open);
  if (action === 'none') return action;

  const dir = mkdtempSync(join(tmpdir(), 'aid-issue-'));
  const bodyFile = join(dir, 'body.md');
  try {
    if (action === 'create') {
      writeFileSync(bodyFile, issueBody(report, label));
      // Creating the label first keeps `issue create` from failing on a fresh repository.
      try {
        await gh(['label', 'create', label, '--description', 'Opened by a scheduled monitor']);
      } catch {
        // It already exists, or cannot be created; `issue create` reports the real problem.
      }
      await gh(['issue', 'create', '--title', issueTitle(report), '--label', label, '--body-file', bodyFile]);
    } else if (action === 'update') {
      writeFileSync(bodyFile, issueBody(report, label));
      await gh(['issue', 'edit', String(open.number), '--title', issueTitle(report), '--body-file', bodyFile]);
    } else {
      writeFileSync(bodyFile, 'The monitor passed again, so this issue is closed.\n');
      await gh(['issue', 'comment', String(open.number), '--body-file', bodyFile]);
      await gh(['issue', 'close', String(open.number)]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return action;
}

function option(args, name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

async function main(argv) {
  try {
    const file = option(argv, '--report');
    const label = option(argv, '--label');
    if (!file || !label) throw new Error('usage: report-issue.mjs --report <file> --label <label>');
    checkLabel(label);
    const action = await reportIssue(JSON.parse(readFileSync(resolve(file), 'utf8')), label);
    console.log(`Issue action for "${label}": ${action}`);
    return 0;
  } catch (error) {
    console.error(String(error?.message ?? error).slice(0, 600));
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
