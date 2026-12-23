// Control-flow tests for dependency-policy.mjs: a fake scanner and throwaway git repositories.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { main } from './dependency-policy.mjs';

const root = mkdtempSync(join(tmpdir(), 'aid-flow-'));
after(() => rmSync(root, { recursive: true, force: true }));

// The fake reads lockfiles under the directory it is given. A lockfile's content is JSON
// shaped like OSV's `packages` array, or the word CORRUPT. It honours .gitignore unless
// it is given --no-ignore, as the real scanner does, and it logs every call.
const fake = join(root, 'fake-osv.mjs');
writeFileSync(
  fake,
  `#!${process.execPath}
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
const argv = process.argv.slice(2);
appendFileSync(process.env.FAKE_LOG, JSON.stringify(argv) + '\\n');
if (process.env.FAKE_FAIL) { for (let i = 0; i < 40; i += 1) console.error('Scanning progress line ' + i + ' of the walk'); console.error('network down'); process.exit(127); }
const dir = argv.at(-1);
const ignoring = !argv.includes('--no-ignore');
const ignored = ignoring && existsSync(join(dir, '.gitignore')) ? readFileSync(join(dir, '.gitignore'), 'utf8').split('\\n') : [];
const skip = (process.env.FAKE_SKIP ?? '').split(',');
const results = [];
let found = false;
let unreadable = false;
function walk(d) {
  for (const name of readdirSync(d)) {
    if (name === '.git') continue;
    const path = join(d, name);
    if (statSync(path).isDirectory()) { walk(path); continue; }
    if (!['pnpm-lock.yaml', 'go.mod', 'Directory.Build.props', 'npm-shrinkwrap.json'].includes(name) || ignored.includes(name) || skip.includes(name)) continue;
    const text = readFileSync(path, 'utf8');
    if (text.trim() === 'CORRUPT') { console.error('Error running javascript/pnpmlock extractor: ' + path.slice(1) + ': could not extract'); unreadable = true; continue; }
    const packages = JSON.parse(text).packages;
    console.error('Scanned ' + path + ' file and found ' + packages.length + ' packages');
    if (packages.length) results.push({ source: { path }, packages });
    if (packages.some((p) => p.groups.length)) found = true;
  }
}
walk(dir);
if (process.env.FAKE_LOOKUP_ERROR) console.error('Error running vulnmatch/osvdev enricher: lookup failed: 503');
writeFileSync(argv[argv.indexOf('--output-file') + 1], JSON.stringify({ results }));
// Like the real scanner: 1 when it found advisories, 127 when it only hit unreadable files, else 0.
process.exit(found ? 1 : unreadable ? 127 : 0);
`,
);
chmodSync(fake, 0o755);

const lock = (...groups) =>
  JSON.stringify({
    packages: groups.length
      ? [{ package: { ecosystem: 'npm', name: 'left-pad', version: '1.0.0' }, groups }]
      : [],
  });
const gating = { ids: ['GHSA-aaaa-bbbb-cccc'], aliases: [], max_severity: '9.1' };
const mild = { ids: ['GHSA-dddd-eeee-ffff'], aliases: [], max_severity: '4.0' };

let counter = 0;
function makeRepo() {
  const dir = join(root, `repo${(counter += 1)}`);
  mkdirSync(dir);
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
      encoding: 'utf8',
    }).trim();
  git('init', '-q', '-b', 'main');
  const repo = {
    dir,
    git,
    commit(files, message = 'c') {
      for (const [name, content] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, name)), { recursive: true });
        writeFileSync(join(dir, name), content);
      }
      git('add', '-f', '--', ...Object.keys(files));
      git('commit', '-q', '-m', message);
      return git('rev-parse', 'HEAD');
    },
  };
  return repo;
}

async function gate(repo, base, env = {}, command = ['diff', '--base', base]) {
  const log = join(root, `calls${(counter += 1)}.log`);
  const saved = { ...process.env };
  Object.assign(process.env, { FAKE_LOG: log, ...env });
  const out = [];
  const err = [];
  const tmpRoot = mkdtempSync(join(root, 'tmp-'));
  const silence = console.error;
  console.error = (...args) => err.push(args.join(' '));
  try {
    const code = await main(command, {
      repoDir: repo.dir,
      scanner: fake,
      delayMs: 0,
      tmpRoot,
      log: (line) => out.push(line),
      error: (line) => err.push(line),
    });
    const calls = existsSync(log)
      ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
      : [];
    return { code, out: out.join('\n'), err: err.join('\n'), calls, tmpRoot, repo };
  } finally {
    console.error = silence;
    for (const key of Object.keys(env).concat('FAKE_LOG')) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

function assertNoLeftovers({ repo, tmpRoot }) {
  assert.deepEqual(readdirSync(tmpRoot), [], 'temporary directories were left behind');
  assert.equal(repo.git('worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length, 1);
}

test('no scanner call when no dependency file changed', async () => {
  const repo = makeRepo();
  const base = repo.commit({ 'pnpm-lock.yaml': lock(gating), 'README.md': 'a' });
  repo.commit({ 'README.md': 'b' });
  const result = await gate(repo, base);
  assert.equal(result.code, 0);
  assert.equal(result.calls.length, 0);
  assert.match(result.out, /skipping/);
});

test('three attempts for scanner errors, then exit 2 and no worktree left', async () => {
  const repo = makeRepo();
  const base = repo.commit({ 'pnpm-lock.yaml': lock() });
  repo.commit({ 'pnpm-lock.yaml': lock(gating) });
  const result = await gate(repo, base, { FAKE_FAIL: '1' });
  assert.equal(result.code, 2);
  assert.equal(result.calls.length, 3);
  assert.match(result.err, /Dependency scan could not run/);
  assert.match(result.err, /network down/, 'the failure text comes from the end of stderr, not its progress lines');
  assertNoLeftovers(result);
});

test('a new gating advisory exits 1, is scanned with --no-ignore and a config outside the trees', async () => {
  const repo = makeRepo();
  const base = repo.commit({ 'pnpm-lock.yaml': lock() });
  repo.commit({ 'pnpm-lock.yaml': lock(gating), 'osv-scanner.toml': '# none\n' });
  const result = await gate(repo, base);
  assert.equal(result.code, 1);
  assert.match(result.out, /GHSA-aaaa-bbbb-cccc/);
  assert.equal(result.calls.length, 2);
  for (const argv of result.calls) {
    assert.ok(argv.includes('--no-ignore'));
    const config = argv[argv.indexOf('--config') + 1];
    const scanned = argv.at(-1);
    assert.ok(!config.startsWith(scanned), 'config must not live inside the scanned tree');
    assert.notEqual(scanned, repo.dir, 'scans a clean checkout, not the working directory');
  }
  assertNoLeftovers(result);
});

test('exit 0 when the advisory is already at the merge base, and a mild new one does not gate', async () => {
  const repo = makeRepo();
  const base = repo.commit({ 'pnpm-lock.yaml': lock(gating) });
  repo.commit({ 'package.json': '{}' });
  const same = await gate(repo, base);
  assert.equal(same.code, 0);
  assert.match(same.out, /New advisories: 0/);
  repo.commit({ 'pnpm-lock.yaml': lock(gating, mild) });
  const mildOnly = await gate(repo, base);
  assert.equal(mildOnly.code, 0);
  assert.match(mildOnly.out, /below threshold/);
  assertNoLeftovers(mildOnly);
});

test('an unparseable lockfile is a scan failure naming the file, not a pass', async () => {
  const repo = makeRepo();
  const base = repo.commit({ 'pnpm-lock.yaml': lock() });
  repo.commit({ 'pnpm-lock.yaml': 'CORRUPT' });
  const result = await gate(repo, base);
  assert.equal(result.code, 2);
  assert.match(result.err, /Dependency scan could not run/);
  assert.match(result.err, /pnpm-lock\.yaml/);
  assert.equal(result.calls.length, 2, 'a corrupt file is not retried');
  assertNoLeftovers(result);
});

test('a tracked dependency file the scanner never read is a scan failure', async () => {
  const repo = makeRepo();
  const base = repo.commit({ 'pnpm-lock.yaml': lock() });
  repo.commit({ 'sub/go.mod': lock(gating) });
  const result = await gate(repo, base, { FAKE_SKIP: 'go.mod' });
  assert.equal(result.code, 2);
  assert.match(result.err, /sub\/go\.mod/);
});

test('adding a .gitignore line cannot hide a lockfile', async () => {
  const repo = makeRepo();
  const base = repo.commit({ 'README.md': 'x', 'pnpm-lock.yaml': lock() });
  repo.commit({ '.gitignore': 'pnpm-lock.yaml\n', 'pnpm-lock.yaml': lock(gating) });
  const result = await gate(repo, base);
  assert.equal(result.code, 1);
  assert.match(result.out, /GHSA-aaaa-bbbb-cccc/);
});

test('a stale branch is not blamed for what changed on the base', async () => {
  const repo = makeRepo();
  repo.commit({ 'pnpm-lock.yaml': lock(gating), 'package.json': '{}' });
  repo.git('checkout', '-q', '-b', 'feature');
  repo.commit({ 'package.json': '{"name":"x"}' });
  repo.git('checkout', '-q', 'main');
  const mainTip = repo.commit({ 'pnpm-lock.yaml': lock() }); // main fixed it
  repo.git('checkout', '-q', 'feature');
  const result = await gate(repo, mainTip);
  assert.equal(result.code, 0);
  assert.match(result.out, /New advisories: 0/);
});

test('a stale branch does not skip the scan because main touched dependencies', async () => {
  const repo = makeRepo();
  repo.commit({ 'README.md': 'a' });
  repo.git('checkout', '-q', '-b', 'feature');
  repo.commit({ 'README.md': 'b' });
  repo.git('checkout', '-q', 'main');
  const mainTip = repo.commit({ 'pnpm-lock.yaml': lock(gating) });
  repo.git('checkout', '-q', 'feature');
  const result = await gate(repo, mainTip);
  assert.equal(result.code, 0);
  assert.equal(result.calls.length, 0);
});

test('an exception more than 90 days away fails the gate before any scan, and is printed', async () => {
  const repo = makeRepo();
  const base = repo.commit({ 'pnpm-lock.yaml': lock() });
  repo.commit({
    'osv-scanner.toml': '[[IgnoredVulns]]\nid = "GHSA-aaaa-bbbb-cccc"\nreason = "later"\nignoreUntil = 2099-01-01\n',
  });
  const result = await gate(repo, base);
  assert.equal(result.code, 1);
  assert.match(result.out, /\[new or changed in this change\] GHSA-aaaa-bbbb-cccc/);
  assert.match(result.out, /more than 90 days/);
  assert.equal(result.calls.length, 0);
});

test('a PR that only adds Directory.Build.props with a vulnerable package is scanned and gated', async () => {
  const repo = makeRepo();
  const base = repo.commit({ 'pnpm-lock.yaml': lock(), 'README.md': 'a' });
  repo.commit({ 'packages/aid-dotnet/Directory.Build.props': lock(gating) });
  const result = await gate(repo, base);
  assert.equal(result.code, 1);
  assert.equal(result.calls.length, 2);
  assert.match(result.out, /GHSA-aaaa-bbbb-cccc/);
});

test('a PR that only adds npm-shrinkwrap.json with a vulnerable package is scanned and gated', async () => {
  const repo = makeRepo();
  const base = repo.commit({ 'README.md': 'a', 'pnpm-lock.yaml': lock() });
  repo.commit({ 'npm-shrinkwrap.json': lock(gating) });
  const result = await gate(repo, base);
  assert.equal(result.code, 1);
});

test('a PR that repairs an unreadable lockfile passes, with a warning naming the file', async () => {
  const repo = makeRepo();
  const base = repo.commit({ 'pnpm-lock.yaml': 'CORRUPT', 'go.mod': lock() });
  repo.commit({ 'pnpm-lock.yaml': lock() });
  const result = await gate(repo, base);
  assert.equal(result.code, 0);
  assert.match(result.out, /Warning: at the merge base, the scanner could not read: .*pnpm-lock\.yaml/);
  assertNoLeftovers(result);
});

test('repairing a lockfile still gates an advisory the repaired file brings in', async () => {
  const repo = makeRepo();
  const base = repo.commit({ 'pnpm-lock.yaml': 'CORRUPT', 'go.mod': lock() });
  repo.commit({ 'pnpm-lock.yaml': lock(gating) });
  const result = await gate(repo, base);
  assert.equal(result.code, 1);
  assert.match(result.out, /GHSA-aaaa-bbbb-cccc/);
});

test('a head that still has an unreadable file fails even when the base was also unreadable', async () => {
  const repo = makeRepo();
  const base = repo.commit({ 'pnpm-lock.yaml': 'CORRUPT', 'go.mod': lock() });
  repo.commit({ 'go.mod': lock(mild) });
  const result = await gate(repo, base);
  assert.equal(result.code, 2);
  assert.match(result.err, /pnpm-lock\.yaml/);
});

test('a scanner that cannot run on the base still fails closed', async () => {
  const repo = makeRepo();
  const base = repo.commit({ 'pnpm-lock.yaml': 'CORRUPT' });
  repo.commit({ 'pnpm-lock.yaml': lock() });
  const result = await gate(repo, base, { FAKE_FAIL: '1' });
  assert.equal(result.code, 2);
  assert.equal(result.calls.length, 3);
});

test('an unreadable head lockfile is named and not retried, even when no advisories were found', async () => {
  const repo = makeRepo();
  const base = repo.commit({ 'pnpm-lock.yaml': lock(), 'go.mod': lock() });
  repo.commit({ 'pnpm-lock.yaml': 'CORRUPT' });
  const result = await gate(repo, base);
  assert.equal(result.code, 2);
  assert.match(result.err, /pnpm-lock\.yaml/);
  assert.equal(result.calls.length, 2);
});

test('a failed advisory lookup is a failed attempt: retried, then exit 2, for base and head', async () => {
  const repo = makeRepo();
  const base = repo.commit({ 'pnpm-lock.yaml': lock() });
  repo.commit({ 'pnpm-lock.yaml': lock(gating) });
  const result = await gate(repo, base, { FAKE_LOOKUP_ERROR: '1' });
  assert.equal(result.code, 2);
  assert.equal(result.calls.length, 3, 'three attempts on the base, which is scanned first');
  assert.match(result.err, /Error running vulnmatch\/osvdev enricher/);
  assertNoLeftovers(result);
});

test('a failed lookup with partial results is not trusted, even when the partial result has advisories', async () => {
  const repo = makeRepo();
  const base = repo.commit({ 'README.md': 'a' });
  repo.commit({ 'pnpm-lock.yaml': lock(gating) });
  const result = await gate(repo, base, { FAKE_LOOKUP_ERROR: '1' });
  assert.equal(result.code, 2, 'must not report exit 1 from partial data');
});

test('when the base was unreadable the failure says some advisories may be older than the change', async () => {
  const repo = makeRepo();
  const base = repo.commit({ 'pnpm-lock.yaml': 'CORRUPT', 'go.mod': lock() });
  repo.commit({ 'pnpm-lock.yaml': lock(gating) });
  const result = await gate(repo, base);
  assert.equal(result.code, 1);
  assert.match(result.out, /may be older than this change/);
});

test('full: writes a report, and refuses to when a lockfile cannot be read', async () => {
  const repo = makeRepo();
  repo.commit({ 'pnpm-lock.yaml': lock(gating) });
  const file = join(root, 'report.json');
  const ok = await gate(repo, '', {}, ['full', '--report', file]);
  assert.equal(ok.code, 0);
  const report = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(report.ok, false);
  assert.match(report.body, /GHSA-aaaa-bbbb-cccc/);
  assertNoLeftovers(ok);

  rmSync(file);
  repo.commit({ 'pnpm-lock.yaml': 'CORRUPT' });
  const bad = await gate(repo, '', {}, ['full', '--report', file]);
  assert.equal(bad.code, 2);
  assert.equal(existsSync(file), false);
  assertNoLeftovers(bad);
});
