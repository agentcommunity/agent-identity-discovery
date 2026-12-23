#!/usr/bin/env node
// One dependency policy for every ecosystem, backed by OSV-Scanner.
//
//   node scripts/dependency-policy.mjs diff --base <sha>      pull request gate
//   node scripts/dependency-policy.mjs full --report <file>   scheduled full scan
//
// Advisory text, package names and exception reasons are untrusted. Nothing here
// builds a shell string: child processes get argument arrays only, and anything
// printed or written to a report is sanitised first.
//
// The scanner accepts some malformed files without any error (garbage yarn.lock,
// gradle.lockfile and requirements.txt were seen passing), so the coverage check proves
// that a file was read, not that it was understood.
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);

export const GATING_THRESHOLD = 7.0;
export const MAX_EXCEPTION_DAYS = 90;
export const REPORT_TITLE = 'Dependency advisories need attention';
export const SCAN_FAILED_MESSAGE = 'Dependency scan could not run';

const repoRoot = resolve(import.meta.dirname, '..');
const DAY_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

/** Gates at CVSS 7.0 or higher, and when there is no usable score (fail closed). */
export function isGating(group) {
  const raw = group?.max_severity;
  if (typeof raw === 'number') return !Number.isFinite(raw) || raw >= GATING_THRESHOLD;
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text === '') return true;
  const score = Number(text);
  if (!Number.isFinite(score)) return true;
  return score >= GATING_THRESHOLD;
}

/** Flattens an OSV JSON result into one record per (package version, advisory group). */
export function flattenScan(scan) {
  const out = [];
  for (const result of scan?.results ?? []) {
    const source = result?.source?.path ?? '';
    for (const pkg of result?.packages ?? []) {
      const info = pkg?.package ?? {};
      for (const group of pkg?.groups ?? []) {
        const ids = (group?.ids ?? []).map(String);
        const aliases = (group?.aliases ?? []).map(String);
        out.push({
          ecosystem: String(info.ecosystem ?? ''),
          name: String(info.name ?? ''),
          version: String(info.version ?? ''),
          source,
          ids,
          aliases,
          keys: new Set([...ids, ...aliases]),
          group,
        });
      }
    }
  }
  return out;
}

function sharesKey(a, b) {
  for (const key of a) if (b.has(key)) return true;
  return false;
}

/** Higher is worse. No score, or one we cannot read, ranks above everything (it gates). */
function severityRank(group) {
  const raw = group?.max_severity;
  const text = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
  const score = Number(text);
  return text === '' || !Number.isFinite(score) ? Number.POSITIVE_INFINITY : score;
}

function sameAdvisory(a, b) {
  return a.ecosystem === b.ecosystem && a.name === b.name && sharesKey(a.keys, b.keys);
}

/** Folds `other` into `target`, keeping the worse severity so a mild copy cannot hide a bad one. */
function fold(target, other) {
  const worse = severityRank(other.group) > severityRank(target.group);
  for (const key of other.keys) target.keys.add(key);
  if (worse) {
    target.group = other.group;
    target.ids = other.ids;
    target.aliases = other.aliases;
    target.version = other.version;
    target.source = other.source;
  }
  if (target.versions && !target.versions.includes(other.version)) target.versions.push(other.version);
}

/**
 * Advisories in the head scan that the base scan did not already have for the
 * same ecosystem and package. Identity is ecosystem + package + any shared id or
 * alias, so a version bump that keeps an old advisory is not new, and the same
 * advisory reaching a second package is. When one advisory appears more than once
 * the most severe copy is kept.
 */
export function newAdvisories(baseScan, headScan) {
  const base = flattenScan(baseScan);
  const found = [];
  for (const advisory of flattenScan(headScan)) {
    if (base.some((other) => sameAdvisory(other, advisory))) continue;
    const same = found.find((other) => sameAdvisory(other, advisory));
    if (same) fold(same, advisory);
    else found.push({ ...advisory, keys: new Set(advisory.keys) });
  }
  return found;
}

// One table drives both "did this change touch a dependency file" and "which tracked
// files must the scanner have read". It lists what the default extractors of OSV-Scanner
// 2.8.1 accept (the `lockfile`, `sbom` and `directory` presets, checked against each
// extractor's FileRequired in osv-scalibr and osv-scanner at that release). `scanned`
// marks files the scanner reads, so each must show up as a scanned source; the others only
// change what it reports. `matches` gets the file name and the repo-relative path.
const names = (...list) => (name) => list.includes(name);
const lower = (value) => value.toLowerCase();
const VENDOR_DIRS = [
  '3rdparty', 'dep', 'deps', 'thirdparty', 'third-party', 'third_party', 'libs', 'external',
  'externals', 'vendor', 'vendored',
];
const OS_DATABASES = [
  'lib/apk/db/installed', 'var/lib/apk/db/installed', 'usr/lib/apk/db/installed',
  'var/lib/dpkg/status', 'usr/lib/opkg/status',
];

export const DEPENDENCY_FILES = [
  {
    scanned: true,
    matches: names(
      // JavaScript
      'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock',
      // Go, Rust
      'go.mod', 'Cargo.lock',
      // Java
      'gradle.lockfile', 'buildscript-gradle.lockfile', 'pom.xml',
      // .NET
      'packages.lock.json', 'packages.config', 'Directory.Packages.props', 'Directory.Build.props',
      // Python
      'poetry.lock', 'uv.lock', 'pdm.lock', 'Pipfile.lock', 'pylock.toml',
      // Other languages
      'composer.lock', 'Gemfile.lock', 'gems.locked', 'mix.lock', 'pubspec.lock',
      'package_config.json', 'renv.lock', 'conan.lock', 'cabal.project.freeze',
      'stack.yaml.lock', 'Package.resolved',
      // OSV-Scanner's own format
      'osv-scanner-custom.json',
    ),
  },
  { scanned: true, matches: (name) => /^pylock\.[^/]*\.toml$/.test(name) },
  { scanned: true, matches: (name) => name.endsWith('.txt') && name.includes('requirements') },
  { scanned: true, matches: (name) => name.endsWith('.pom') },
  {
    scanned: true,
    matches: (name) => ['.csproj', '.vbproj', '.fsproj', '.deps.json'].some((ext) => name.endsWith(ext)),
  },
  { scanned: true, matches: (_name, path) => /(^|\/)gradle\/verification-metadata\.xml$/.test(path) },
  {
    // CycloneDX: *.cdx.json, *.cdx.xml, bom.json, bom.xml. SPDX: *.spdx, or ".spdx." in the
    // name, with a .json, .spdx, .yml, .rdf or .xml extension. Both ignore case.
    scanned: true,
    matches: (name) => {
      const base = lower(name);
      const cdx = base.endsWith('.cdx.json') || base.endsWith('.cdx.xml') || ['bom.json', 'bom.xml'].includes(base);
      const spdx =
        (base.endsWith('.spdx') || base.includes('.spdx.')) &&
        ['.json', '.spdx', '.yml', '.rdf', '.xml'].some((ext) => base.endsWith(ext));
      return cdx || spdx;
    },
  },
  {
    scanned: false,
    matches: names(
      'package.json', 'pnpm-workspace.yaml', 'bun.lockb', 'deno.lock', 'go.sum', 'Cargo.toml',
      'pyproject.toml', 'Pipfile', 'build.gradle', 'build.gradle.kts', 'settings.gradle',
      'settings.gradle.kts', 'libs.versions.toml', 'osv-scanner.toml',
    ),
  },
  // MSBuild files that can carry package references or versions for a .NET project.
  { scanned: false, matches: (name) => name.endsWith('.props') || name.endsWith('.targets') },
  // C and C++ sources under a vendored-library directory, which the scanner fingerprints.
  {
    scanned: false,
    matches: (name, path) =>
      ['.hpp', '.h', '.hh', '.cc', '.c', '.cpp'].some((ext) => name.endsWith(ext)) &&
      path.split('/').slice(0, -1).some((part) => VENDOR_DIRS.includes(part)),
  },
  // Operating-system package databases, read only at these exact paths.
  { scanned: false, matches: (_name, path) => OS_DATABASES.includes(path) },
];

const toSlash = (path) => String(path).replaceAll('\\', '/');

/** True when any changed path can change what the dependency scan reports. */
export function touchesDependencies(paths) {
  return paths.some((raw) => {
    const path = toSlash(raw);
    return DEPENDENCY_FILES.some((entry) => entry.matches(basename(path), path));
  });
}

/** Tracked files the scanner is expected to have read (it skips anything under node_modules). */
export function expectedSources(paths) {
  return paths.filter((raw) => {
    const path = toSlash(raw);
    return (
      !path.split('/').includes('node_modules') &&
      DEPENDENCY_FILES.some((entry) => entry.scanned && entry.matches(basename(path), path))
    );
  });
}

// ---------------------------------------------------------------------------
// Exceptions in osv-scanner.toml
// ---------------------------------------------------------------------------

const EXCEPTION_KEYS = new Set(['id', 'reason', 'ignoreUntil']);

function parseValue(text) {
  let match = text.match(/^"((?:[^"\\\n]|\\["\\])*)"\s*(?:#.*)?$/);
  if (match) return { kind: 'string', value: match[1].replace(/\\(["\\])/g, '$1') };
  match = text.match(/^'([^'\n]*)'\s*(?:#.*)?$/);
  if (match) return { kind: 'string', value: match[1] };
  match = text.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2}))?\s*(?:#.*)?$/,
  );
  if (match) {
    const [, y, mo, d, h, mi, s, zone] = match;
    const date = zone
      ? new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}${zone}`)
      : new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
    const stamp = date.getTime();
    if (Number.isNaN(stamp)) return null;
    if (!zone && (date.getUTCMonth() + 1 !== Number(mo) || date.getUTCDate() !== Number(d))) {
      return null;
    }
    return { kind: 'date', value: date };
  }
  return null;
}

/**
 * Strict parser for the small subset of TOML this repository uses: repeated
 * [[IgnoredVulns]] tables with `id`, `reason` and `ignoreUntil`. Anything else
 * is an error, so an unfamiliar construct cannot slip a weaker gate through.
 */
export function parseExceptions(toml) {
  const entries = [];
  const errors = [];
  let current = null;
  const lines = String(toml).split(/\r?\n/);
  lines.forEach((raw, index) => {
    const at = `osv-scanner.toml:${index + 1}`;
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) return;
    if (line.startsWith('[')) {
      if (/^\[\[IgnoredVulns\]\]\s*(?:#.*)?$/.test(line)) {
        current = { line: index + 1, fields: {} };
        entries.push(current);
      } else {
        current = null;
        errors.push(`${at}: unsupported table; only [[IgnoredVulns]] is allowed`);
      }
      return;
    }
    const kv = line.match(/^([A-Za-z]+)\s*=\s*(.*)$/);
    if (!kv) {
      errors.push(`${at}: line not understood`);
      return;
    }
    if (!current) {
      errors.push(`${at}: key outside an [[IgnoredVulns]] table`);
      return;
    }
    const [, key, rest] = kv;
    if (!EXCEPTION_KEYS.has(key)) {
      errors.push(`${at}: unknown key "${key}"`);
      return;
    }
    if (key in current.fields) {
      errors.push(`${at}: duplicate key "${key}"`);
      return;
    }
    const value = parseValue(rest.trim());
    if (!value) {
      errors.push(`${at}: cannot parse the value of "${key}"`);
      return;
    }
    if (key === 'ignoreUntil' ? value.kind !== 'date' : value.kind !== 'string') {
      errors.push(
        `${at}: "${key}" must be ${key === 'ignoreUntil' ? 'a TOML date such as 2026-03-01' : 'a quoted string'}`,
      );
      return;
    }
    current.fields[key] = value.value;
  });
  return { entries, errors };
}

/** Returns a list of problems; an empty list means every exception is acceptable. */
export function validateExceptions(toml, now = new Date()) {
  const { entries, errors } = parseExceptions(toml);
  const problems = [...errors];
  const limit = now.getTime() + MAX_EXCEPTION_DAYS * DAY_MS;
  for (const { line, fields } of entries) {
    const at = `osv-scanner.toml:${line}`;
    const label = typeof fields.id === 'string' ? fields.id : 'entry';
    if (fields.id === undefined || !/^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/.test(fields.id)) {
      problems.push(`${at}: exception needs an advisory "id" such as GHSA-xxxx-xxxx-xxxx`);
    }
    if (fields.reason === undefined || fields.reason.trim() === '') {
      problems.push(`${at}: exception ${label} is missing a "reason"`);
    } else if (/[\u0000-\u001f\u007f]/.test(fields.reason)) {
      problems.push(`${at}: exception ${label} has control characters in its "reason"`);
    }
    if (fields.ignoreUntil === undefined) {
      problems.push(`${at}: exception ${label} is missing "ignoreUntil"`);
    } else if (fields.ignoreUntil.getTime() > limit) {
      problems.push(
        `${at}: exception ${label} ignores until ${fields.ignoreUntil.toISOString().slice(0, 10)}, more than ${MAX_EXCEPTION_DAYS} days away`,
      );
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Output hygiene
// ---------------------------------------------------------------------------

/**
 * One printable line of at most `max` characters: no control characters, backticks or
 * angle brackets, and nothing that GitHub Actions would read as a workflow command.
 */
export function clean(value, max = 120) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/[`<>]/g, "'")
    .replaceAll('::', ': :')
    .replaceAll('##[', '# #[')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function describe(advisory) {
  const ids = [...advisory.ids].map((id) => clean(id, 40)).join(', ');
  const score = String(advisory.group?.max_severity ?? '').trim();
  const severity = score === '' ? 'no score' : `CVSS ${clean(score, 12)}`;
  return `${clean(advisory.ecosystem, 20)} ${clean(advisory.name, 100)}@${clean(advisory.version, 40)}: ${ids} (${severity})`;
}

function exceptionLines(toml, baseToml) {
  const current = parseExceptions(toml).entries.map((entry) => entry.fields);
  const before = parseExceptions(baseToml ?? '').entries.map((entry) => entry.fields);
  const same = (a, b) =>
    a.id === b.id &&
    a.reason === b.reason &&
    a.ignoreUntil?.getTime() === b.ignoreUntil?.getTime();
  return current.map((fields) => {
    const until =
      fields.ignoreUntil instanceof Date ? fields.ignoreUntil.toISOString().slice(0, 10) : '?';
    const added = baseToml === undefined || !before.some((other) => same(other, fields));
    return `  ${added ? '[new or changed in this change] ' : ''}${clean(fields.id, 64)} until ${until}: ${clean(fields.reason, 200)}`;
  });
}

// ---------------------------------------------------------------------------
// Running the scanner
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** A scan that ran but cannot be trusted. It is not retried: the same input fails the same way. */
class UntrustedScan extends Error {}

async function git(args, options = {}) {
  const { stdout } = await run('git', args, { maxBuffer: 64 * 1024 * 1024, ...options });
  return stdout;
}

function realOrSame(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Files named in the scanner's "Error running <extractor> extractor:" log blocks. */
function extractorErrors(stderr) {
  const lines = String(stderr).split('\n');
  const found = [];
  lines.forEach((line, index) => {
    const head = line.match(/^Error running (\S+) extractor:(.*)$/);
    if (!head) return;
    if (head[2].trim() !== '') found.push(head[2].trim());
    for (let next = index + 1; next < lines.length && /^\s+\S/.test(lines[next]); next += 1) {
      found.push(lines[next].trim());
    }
    if (head[2].trim() === '' && found.length === 0) found.push(head[1]);
  });
  return found.map((entry) => clean(entry, 200));
}

/**
 * Log lines that mean the scan may be incomplete for a reason no file explains. OSV-Scanner 2.8.1
 * logs "Error running <plugin> <type>: ..." for every plugin that did not succeed
 * (pkg/osvscanner/scan.go), where the type is extractor, enricher, detector, annotator or plugin.
 * Only extractor errors name an unreadable file. An enricher error is a failed advisory lookup:
 * the scanner may still exit 1 with partial results, which must not be trusted. It also logs, and
 * carries on, when it cannot read or ignores the config file (our exceptions would not apply).
 */
function incompleteScan(stderr) {
  const lines = String(stderr).split('\n');
  const found = [];
  lines.forEach((line, index) => {
    const running = line.startsWith('Error running ');
    if (running && /^Error running \S+ extractor:/.test(line)) return;
    if (!running && !/^(Failed to read config file|Ignored invalid config file)/.test(line)) return;
    found.push(line.trim());
    for (let next = index + 1; next < lines.length && /^\s+\S/.test(lines[next]); next += 1) {
      found.push(lines[next].trim());
    }
  });
  return found.map((entry) => clean(entry, 200));
}

/** The part of the scanner's stderr that explains a failure: its error lines, else the end. */
function failureText(stderr) {
  const lines = String(stderr).split('\n');
  const errors = lines.filter((line) => /^(Error running |\s+\S+: |Failed |Ignored invalid)/.test(line));
  const text = errors.length > 0 ? errors.join(' | ') : lines.filter(Boolean).slice(-5).join(' | ');
  return clean(text, 500);
}

/**
 * The scanner logs, rather than fails, when it cannot read a file, and it skips files it
 * was not asked about. Either would leave a hole in the gate, so every tracked file it is
 * expected to read must show up as scanned, and no extractor may have reported an error.
 * Returns what is wrong, empty when the scan can be trusted.
 */
async function coverageProblems(dir, scanned, stderr) {
  const problems = [];
  const errors = extractorErrors(stderr);
  if (errors.length > 0) {
    problems.push(`the scanner could not read: ${errors.slice(0, 5).join(' | ')}`);
  }
  const root = realOrSame(dir);
  const seen = new Set(scanned.map((path) => relative(root, realOrSame(path))));
  const tracked = (await git(['ls-files', '-z'], { cwd: dir })).split('\0').filter(Boolean);
  const missing = expectedSources(tracked).filter((path) => !seen.has(path));
  if (missing.length > 0) {
    problems.push(
      `the scanner did not read ${missing.length} dependency file(s): ${missing.slice(0, 10).map((path) => clean(path, 150)).join(', ')}`,
    );
  }
  return problems;
}

/**
 * Scans `dir`, a clean checkout. Exit 0 and 1 are results; anything else is retried, then
 * thrown. Gitignored files are scanned too, so a .gitignore line cannot hide a lockfile.
 * With `tolerateUnreadable`, files the scanner could not read do not fail the scan: they
 * are listed in `result.unreadable` instead (used for the base, where fewer advisories can
 * only make more of them count as new).
 */
export async function scan(
  dir,
  config,
  { attempts = 3, delayMs = 5000, scanner: binary, tmpRoot = tmpdir(), tolerateUnreadable = false } = {},
) {
  const scanner = binary ?? process.env.OSV_SCANNER ?? 'osv-scanner';
  const work = mkdtempSync(join(tmpRoot, 'aid-osv-'));
  const outFile = join(work, 'out.json');
  let lastError = 'unknown error';
  try {
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        let code = 0;
        let stderr = '';
        try {
          ({ stderr } = await run(
            scanner,
            [
              'scan',
              'source',
              '-r',
              '--no-ignore',
              '--all-packages',
              '--format',
              'json',
              '--output-file',
              outFile,
              '--config',
              config,
              dir,
            ],
            { maxBuffer: 64 * 1024 * 1024, timeout: 10 * 60 * 1000 },
          ));
        } catch (error) {
          if (typeof error?.code !== 'number') throw error;
          code = error.code;
          stderr = error.stderr ?? '';
          // 1 means advisories were found. 127 is also a result when it only hit unreadable files
          // (and found nothing): the result file exists and every error names an extractor.
          const unreadableOnly =
            code === 127 && existsSync(outFile) && /^Error running \S+ extractor:/m.test(stderr);
          if (code !== 1 && !unreadableOnly) {
            throw new Error(`osv-scanner exited with ${code}: ${failureText(stderr)}`);
          }
        }
        const incomplete = incompleteScan(stderr);
        if (incomplete.length > 0) {
          throw new Error(`osv-scanner reported an incomplete scan: ${incomplete.slice(0, 5).join(' | ')}`);
        }
        if (!existsSync(outFile)) throw new Error(`osv-scanner (exit ${code}) wrote no result`);
        const result = JSON.parse(readFileSync(outFile, 'utf8'));
        const scanned = [
          ...flattenScan(result).map((item) => item.source),
          ...[...String(stderr).matchAll(/^Scanned (.+) file and found \d+ packages?$/gm)].map(
            (match) => match[1],
          ),
        ];
        const problems = await coverageProblems(dir, scanned, stderr);
        if (problems.length > 0) {
          if (!tolerateUnreadable) throw new UntrustedScan(problems.join('; '));
          result.unreadable = problems;
        }
        return result;
      } catch (error) {
        lastError = clean(error?.message ?? error, 600);
        if (error instanceof UntrustedScan) throw new Error(`${SCAN_FAILED_MESSAGE}: ${lastError}`);
        console.error(`Scan attempt ${attempt}/${attempts} failed: ${lastError}`);
        rmSync(outFile, { force: true });
        if (attempt < attempts) await sleep(delayMs);
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  throw new Error(`${SCAN_FAILED_MESSAGE}: ${lastError}`);
}

function checkRef(ref) {
  if (!/^[0-9A-Za-z][0-9A-Za-z._/-]*$/.test(ref ?? '') || ref.includes('..')) {
    throw new Error('--base must be a commit SHA or branch name');
  }
  return ref;
}

async function showFile(repoDir, rev) {
  try {
    return await git(['show', `${rev}:osv-scanner.toml`], { cwd: repoDir });
  } catch {
    return undefined;
  }
}

/** Checks out `rev` into `<root>/<name>` and returns a function that removes it again. */
async function checkout(repoDir, root, name, rev) {
  const dir = join(root, name);
  await git(['worktree', 'add', '--detach', dir, rev], { cwd: repoDir });
  return dir;
}

async function removeWorktrees(repoDir, root, dirs) {
  for (const dir of dirs) {
    try {
      await git(['worktree', 'remove', '--force', dir], { cwd: repoDir });
    } catch {
      // The directory is removed below either way.
    }
  }
  rmSync(root, { recursive: true, force: true });
  try {
    await git(['worktree', 'prune'], { cwd: repoDir });
  } catch {
    // Best effort.
  }
}

// ---------------------------------------------------------------------------
// diff
// ---------------------------------------------------------------------------

export async function runDiff(
  base,
  { repoDir = repoRoot, log = console.log, delayMs, scanner, tmpRoot = tmpdir() } = {},
) {
  checkRef(base);
  let mergeBase;
  try {
    mergeBase = (await git(['merge-base', base, 'HEAD'], { cwd: repoDir })).trim();
  } catch {
    throw new Error(`${SCAN_FAILED_MESSAGE}: no merge base with ${clean(base, 80)}; fetch the full history`);
  }
  // Only what this branch changed since it left the base counts, not what landed on the base since.
  const changed = (await git(['diff', '--name-only', '-z', mergeBase, 'HEAD', '--'], { cwd: repoDir }))
    .split('\0')
    .filter(Boolean);
  if (!touchesDependencies(changed)) {
    log('No dependency file changed; skipping the dependency scan.');
    return 0;
  }

  // Exceptions come from the committed head file; the same text is what the scanner reads.
  const toml = (await showFile(repoDir, 'HEAD')) ?? '';
  const baseToml = await showFile(repoDir, mergeBase);
  const exceptions = exceptionLines(toml, baseToml);
  log(`Exceptions in osv-scanner.toml: ${exceptions.length === 0 ? 'none' : exceptions.length}`);
  for (const line of exceptions) log(line);
  const problems = validateExceptions(toml, new Date());
  if (problems.length > 0) {
    log('osv-scanner.toml is not acceptable:');
    for (const problem of problems) log(`  ${clean(problem, 300)}`);
    return 1;
  }

  const root = mkdtempSync(join(tmpRoot, 'aid-dep-'));
  const dirs = [];
  try {
    const baseDir = await checkout(repoDir, root, 'base', mergeBase);
    dirs.push(baseDir);
    const headDir = await checkout(repoDir, root, 'head', 'HEAD');
    dirs.push(headDir);
    // One config for both scans, read from outside both trees, so a nested
    // osv-scanner.toml cannot replace it and the base is judged by the same rules.
    const config = join(root, 'osv-scanner.toml');
    writeFileSync(config, toml);
    const options = { scanner, tmpRoot, ...(delayMs === undefined ? {} : { delayMs }) };
    const baseScan = await scan(baseDir, config, { ...options, tolerateUnreadable: true });
    for (const problem of baseScan.unreadable ?? []) {
      log(
        `Warning: at the merge base, ${problem}. Using its partial result; a smaller base can only make more advisories count as new.`,
      );
    }
    const headScan = await scan(headDir, config, options);
    const fresh = newAdvisories(baseScan, headScan);
    const gating = fresh.filter((advisory) => isGating(advisory.group));
    log(
      `New advisories: ${fresh.length} (${gating.length} at CVSS ${GATING_THRESHOLD.toFixed(1)} or higher, or unscored).`,
    );
    const below = fresh.filter((item) => !gating.includes(item));
    for (const advisory of below.slice(0, 20)) log(`  below threshold: ${describe(advisory)}`);
    if (below.length > 20) log(`  ...and ${below.length - 20} more below threshold.`);
    if (gating.length === 0) return 0;
    log('This change introduces gating advisories:');
    for (const advisory of gating) log(`  ${describe(advisory)}`);
    if ((baseScan.unreadable ?? []).length > 0) {
      log(
        'The merge base had unreadable dependency files, so some advisories listed above may be older than this change.',
      );
    }
    log('Upgrade the dependency, or add a time-limited exception to osv-scanner.toml with a reason.');
    return 1;
  } finally {
    await removeWorktrees(repoDir, root, dirs);
  }
}

// ---------------------------------------------------------------------------
// full
// ---------------------------------------------------------------------------

const MAX_REPORT_LINES = 150;

export function buildReport(headScan, problems = []) {
  const all = [];
  for (const advisory of flattenScan(headScan)) {
    const known = all.find((other) => sameAdvisory(other, advisory));
    if (known) fold(known, advisory);
    else all.push({ ...advisory, keys: new Set(advisory.keys), versions: [advisory.version] });
  }
  const gating = all.filter((advisory) => isGating(advisory.group));
  const below = all.length - gating.length;
  const lines = [];
  if (problems.length > 0) {
    lines.push('### osv-scanner.toml needs fixing', '');
    for (const problem of problems) lines.push(`- ${clean(problem, 300)}`);
    lines.push('');
  }
  if (gating.length > 0) {
    lines.push(
      `${gating.length} advisories are at CVSS ${GATING_THRESHOLD.toFixed(1)} or higher, or have no score. ` +
        `${below} more are below the threshold and are not listed.`,
      '',
    );
    const byEcosystem = new Map();
    for (const advisory of gating) {
      const key = clean(advisory.ecosystem, 30) || 'unknown';
      byEcosystem.set(key, [...(byEcosystem.get(key) ?? []), advisory]);
    }
    let printed = 0;
    for (const [ecosystem, items] of [...byEcosystem].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`### ${ecosystem} (${items.length})`, '');
      for (const advisory of items) {
        if (printed >= MAX_REPORT_LINES) break;
        printed += 1;
        const ids = advisory.ids.map((id) => clean(id, 40));
        const links = ids
          .filter((id) => /^[A-Za-z0-9-]+$/.test(id))
          .slice(0, 1)
          .map((id) => ` https://osv.dev/${id}`);
        const score = String(advisory.group?.max_severity ?? '').trim();
        lines.push(
          `- \`${clean(advisory.name, 100)}@${advisory.versions.map((v) => clean(v, 40)).join(', ')}\`: ` +
            `${ids.map((id) => `\`${id}\``).join(', ')} (${score === '' ? 'no score' : `CVSS ${clean(score, 12)}`})${links.join('')}`,
        );
      }
      lines.push('');
    }
    if (gating.length > printed) lines.push(`...and ${gating.length - printed} more.`, '');
  } else if (problems.length === 0) {
    lines.push(
      `No advisories at CVSS ${GATING_THRESHOLD.toFixed(1)} or higher. ${below} below the threshold.`,
    );
  }
  return {
    ok: gating.length === 0 && problems.length === 0,
    title: REPORT_TITLE,
    body: lines.join('\n').trim(),
  };
}

export async function runFull(
  reportFile,
  { repoDir = repoRoot, log = console.log, delayMs, scanner, tmpRoot = tmpdir() } = {},
) {
  const toml = (await showFile(repoDir, 'HEAD')) ?? '';
  const problems = validateExceptions(toml, new Date());
  const root = mkdtempSync(join(tmpRoot, 'aid-dep-'));
  const dirs = [];
  try {
    const headDir = await checkout(repoDir, root, 'head', 'HEAD');
    dirs.push(headDir);
    const config = join(root, 'osv-scanner.toml');
    writeFileSync(config, toml);
    const options = { scanner, tmpRoot, ...(delayMs === undefined ? {} : { delayMs }) };
    const report = buildReport(await scan(headDir, config, options), problems);
    writeFileSync(resolve(reportFile), `${JSON.stringify(report, null, 2)}\n`);
    log(`Full scan finished: ${report.ok ? 'no gating advisories' : 'advisories need attention'}.`);
    return 0;
  } finally {
    await removeWorktrees(repoDir, root, dirs);
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function option(args, name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

export async function main(argv, options = {}) {
  const [command, ...rest] = argv;
  try {
    if (command === 'diff') {
      const base = option(rest, '--base');
      if (!base) throw new Error('usage: dependency-policy.mjs diff --base <sha>');
      return await runDiff(base, options);
    }
    if (command === 'full') {
      const file = option(rest, '--report');
      if (!file) throw new Error('usage: dependency-policy.mjs full --report <file>');
      return await runFull(file, options);
    }
    throw new Error('usage: dependency-policy.mjs diff --base <sha> | full --report <file>');
  } catch (error) {
    (options.error ?? console.error)(clean(error?.message ?? error, 800));
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
