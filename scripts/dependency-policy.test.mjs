import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildReport,
  expectedSources,
  clean,
  isGating,
  newAdvisories,
  parseExceptions,
  touchesDependencies,
  validateExceptions,
} from './dependency-policy.mjs';

// Small excerpts of real OSV-Scanner JSON output.
function scan(...packages) {
  return { results: [{ source: { path: '/x/lock' }, packages }] };
}
function pkg(ecosystem, name, version, ...groups) {
  return { package: { ecosystem, name, version }, groups };
}
const goNet = (version, ...groups) => pkg('Go', 'golang.org/x/net', version, ...groups);
const high = { ids: ['GHSA-aaaa-bbbb-cccc'], aliases: ['CVE-2026-1', 'GHSA-aaaa-bbbb-cccc'], max_severity: '8.6' };
const unscored = { ids: ['GO-2026-4440'], aliases: ['CVE-2025-47911', 'GO-2026-4440'], max_severity: '' };

test('isGating: 7.0 gates, 6.9 does not, no score gates', () => {
  assert.equal(isGating({ max_severity: '7.0' }), true);
  assert.equal(isGating({ max_severity: '8.6' }), true);
  assert.equal(isGating({ max_severity: '6.9' }), false);
  assert.equal(isGating({ max_severity: '' }), true);
  assert.equal(isGating({}), true);
  assert.equal(isGating({ max_severity: 'CVSS:3.1/AV:N' }), true);
});

test('newAdvisories: a version bump that keeps an old advisory is not new', () => {
  const base = scan(goNet('0.41.0', unscored));
  const head = scan(goNet('0.42.0', { ...unscored, ids: ['GO-2026-4440', 'GHSA-new'] }));
  assert.deepEqual(newAdvisories(base, head), []);
});

test('newAdvisories: matches on any shared alias even when ids differ', () => {
  const base = scan(goNet('0.41.0', { ids: ['GO-2026-4440'], aliases: ['CVE-2025-47911'] }));
  const head = scan(goNet('0.41.0', { ids: ['GHSA-zzzz'], aliases: ['CVE-2025-47911'] }));
  assert.deepEqual(newAdvisories(base, head), []);
});

test('newAdvisories: the same advisory on a second package is new', () => {
  const base = scan(goNet('0.41.0', unscored));
  const head = scan(goNet('0.41.0', unscored), pkg('Go', 'golang.org/x/text', '0.26.0', unscored));
  const found = newAdvisories(base, head);
  assert.equal(found.length, 1);
  assert.equal(found[0].name, 'golang.org/x/text');
});

test('newAdvisories: same name in another ecosystem is new, a new advisory is new', () => {
  const base = scan(goNet('0.41.0', unscored));
  const head = scan(
    goNet('0.41.0', unscored, high),
    pkg('npm', 'golang.org/x/net', '1.0.0', unscored),
  );
  const found = newAdvisories(base, head);
  assert.deepEqual(found.map((item) => `${item.ecosystem}:${item.ids[0]}`).sort(), [
    'Go:GHSA-aaaa-bbbb-cccc',
    'npm:GO-2026-4440',
  ]);
});

test('newAdvisories: one advisory on two versions of a package is reported once', () => {
  const found = newAdvisories(scan(), scan(pkg('crates.io', 'rand', '0.8.5', high), pkg('crates.io', 'rand', '0.9.2', high)));
  assert.equal(found.length, 1);
});

test('newAdvisories: tolerates empty scans', () => {
  assert.deepEqual(newAdvisories({}, { results: [] }), []);
});

test('touchesDependencies', () => {
  for (const path of [
    'pnpm-lock.yaml',
    'package.json',
    'packages/aid/package.json',
    'packages/aid-go/go.mod',
    'packages/aid-go/go.sum',
    'packages/aid-rs/Cargo.toml',
    'packages/aid-rs/Cargo.lock',
    'packages/aid-dotnet/src/AidDiscovery.csproj',
    'packages/aid-py/pyproject.toml',
    'packages/aid-java/build.gradle',
    'packages/aid-java/gradle.lockfile',
    'osv-scanner.toml',
  ]) {
    assert.equal(touchesDependencies([path]), true, path);
  }
  assert.equal(touchesDependencies(['README.md', 'packages/aid/src/index.ts']), false);
  assert.equal(touchesDependencies([]), false);
  assert.equal(touchesDependencies(['README.md', 'go.mod']), true);
});

const now = new Date('2026-12-22T12:00:00Z');
const entry = (lines) => `[[IgnoredVulns]]\n${lines.join('\n')}\n`;

test('validateExceptions: accepts a complete, short-lived exception and an empty file', () => {
  assert.deepEqual(validateExceptions('', now), []);
  assert.deepEqual(validateExceptions('# nothing yet\n', now), []);
  assert.deepEqual(
    validateExceptions(
      entry(['id = "GHSA-aaaa-bbbb-cccc"', 'ignoreUntil = 2027-02-01', 'reason = "No fix yet" # why']),
      now,
    ),
    [],
  );
});

test('validateExceptions: rejects a missing reason', () => {
  const problems = validateExceptions(entry(['id = "GHSA-aaaa-bbbb-cccc"', 'ignoreUntil = 2027-02-01']), now);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /missing a "reason"/);
  assert.match(validateExceptions(entry(['id = "GHSA-aaaa-bbbb-cccc"', 'ignoreUntil = 2027-02-01', 'reason = "  "']), now)[0], /reason/);
});

test('validateExceptions: rejects a missing ignoreUntil', () => {
  const problems = validateExceptions(entry(['id = "GHSA-aaaa-bbbb-cccc"', 'reason = "x"']), now);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /missing "ignoreUntil"/);
});

test('validateExceptions: rejects an exception more than 90 days away', () => {
  const far = entry(['id = "GHSA-aaaa-bbbb-cccc"', 'ignoreUntil = 2027-03-23', 'reason = "x"']); // 91 days
  assert.match(validateExceptions(far, now)[0], /more than 90 days/);
  const ok = entry(['id = "GHSA-aaaa-bbbb-cccc"', 'ignoreUntil = 2027-03-21', 'reason = "x"']); // 89 days
  assert.deepEqual(validateExceptions(ok, now), []);
});

test('validateExceptions: rejects what it does not understand', () => {
  const bad = [
    '[[PackageOverrides]]\nname = "x"\nignore = true\n',
    'GoVersionOverride = "1.22"\n',
    entry(['id = "GHSA-aaaa-bbbb-cccc"', 'ignoreUntil = "2027-02-01"', 'reason = "x"']),
    entry(['id = "GHSA-aaaa-bbbb-cccc"', 'ignoreUntil = 2027-02-31', 'reason = "x"']),
    entry(['id = "GHSA-aaaa-bbbb-cccc"', 'ignoreUntil = 2027-02-01', 'reason = "x"', 'ignore = true']),
    entry(['id = "GHSA-aaaa-bbbb-cccc"', 'id = "GHSA-dddd"', 'ignoreUntil = 2027-02-01', 'reason = "x"']),
    entry(['id = "GHSA-aaaa-bbbb-cccc"', 'ignoreUntil = 2027-02-01', 'reason = """multi\nline"""']),
    entry(['id = "a b"', 'ignoreUntil = 2027-02-01', 'reason = "x"']),
    'id = "GHSA-aaaa-bbbb-cccc"\n',
  ];
  for (const toml of bad) assert.notDeepEqual(validateExceptions(toml, now), [], toml);
});

test('parseExceptions: reads several entries, datetimes and literal strings', () => {
  const { entries, errors } = parseExceptions(
    `${entry(['id = "GO-2026-1"', 'ignoreUntil = 2027-01-15T00:00:00Z', "reason = 'a \"quoted\" word'"])}\n${entry(['id = "RUSTSEC-2026-1"', 'ignoreUntil = 2027-01-20', 'reason = "r"'])}`,
  );
  assert.deepEqual(errors, []);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].fields.reason, 'a "quoted" word');
});

test('clean strips control characters, backticks and markup, and caps length', () => {
  assert.equal(clean('a\nb\r`c`<d>'), "a b 'c''d'");
  assert.equal(clean('x'.repeat(500), 20).length, 20);
});

test('buildReport: lists gating advisories by ecosystem and ignores low scores', () => {
  const low = { ids: ['GHSA-low'], aliases: [], max_severity: '3.1' };
  const hostile = { ids: ['GHSA-evil'], aliases: [], max_severity: '9.0' };
  const report = buildReport({
    results: [
      {
        packages: [
          goNet('0.41.0', unscored),
          pkg('crates.io', 'quinn-proto', '0.11.13', { ids: ['RUSTSEC-2026-0037'], aliases: [], max_severity: '8.7' }),
          pkg('npm', 'fast-uri', '3.1.0', low),
          pkg('npm', '@x/pkg`\n# injected', '1.0.0', hostile),
        ],
      },
    ],
  });
  assert.equal(report.ok, false);
  assert.equal(report.title, 'Dependency advisories need attention');
  for (const text of ['### Go (1)', '### crates.io (1)', '### npm (1)', 'golang.org/x/net', 'quinn-proto', 'GHSA-evil']) {
    assert.ok(report.body.includes(text), text);
  }
  assert.ok(!report.body.includes('GHSA-low'));
  assert.ok(!/\n# injected/.test(report.body));
});

test('buildReport: ok with no gating advisories, not ok with invalid exceptions', () => {
  assert.equal(buildReport({ results: [] }).ok, true);
  const bad = buildReport({ results: [] }, ['osv-scanner.toml:3: nope']);
  assert.equal(bad.ok, false);
  assert.match(bad.body, /nope/);
});

test('touchesDependencies: every file the scanner reads, one table', () => {
  for (const path of [
    'package-lock.json', 'yarn.lock', 'bun.lock', 'poetry.lock', 'uv.lock', 'pdm.lock', 'Pipfile.lock',
    'requirements.txt', 'a/dev-requirements.txt', 'a/requirements-dev.txt', 'pom.xml',
    'packages.lock.json', 'pnpm-workspace.yaml', 'composer.lock', 'Gemfile.lock', 'x/app.deps.json',
  ]) {
    assert.equal(touchesDependencies([path]), true, path);
  }
  assert.equal(touchesDependencies(['docs/requirements.md', 'notes.txt']), false);
});

test('expectedSources uses the same table and leaves out files the scanner does not read', () => {
  assert.deepEqual(
    expectedSources([
      'pnpm-lock.yaml', 'packages/aid-go/go.mod', 'packages/aid-go/go.sum', 'package.json',
      'packages/aid-py/requirements-dev.txt', 'README.md',
    ]),
    ['pnpm-lock.yaml', 'packages/aid-go/go.mod', 'packages/aid-py/requirements-dev.txt'],
  );
});

test('newAdvisories keeps the most severe copy of a duplicated advisory, in either order', () => {
  const mild = { ids: ['GHSA-x'], aliases: ['CVE-1'], max_severity: '5.0' };
  const bad = { ids: ['GHSA-y'], aliases: ['CVE-1'], max_severity: '9.0' };
  for (const order of [[mild, bad], [bad, mild]]) {
    const head = scan(...order.map((group, i) => pkg('npm', 'x', `1.0.${i}`, group)));
    const found = newAdvisories(scan(), head);
    assert.equal(found.length, 1);
    assert.equal(isGating(found[0].group), true);
  }
  const unscored = { ids: ['GHSA-z'], aliases: ['CVE-1'], max_severity: '' };
  const found = newAdvisories(scan(), scan(pkg('npm', 'x', '1', mild), pkg('npm', 'x', '2', unscored)));
  assert.equal(isGating(found[0].group), true);
});

test('buildReport keeps the most severe copy of a duplicated advisory, in either order', () => {
  const mild = { ids: ['GHSA-x'], aliases: ['CVE-1'], max_severity: '5.0' };
  const bad = { ids: ['GHSA-y'], aliases: ['CVE-1'], max_severity: '9.0' };
  for (const order of [[mild, bad], [bad, mild]]) {
    const report = buildReport(scan(...order.map((group, i) => pkg('npm', 'x', `1.0.${i}`, group))));
    assert.equal(report.ok, false);
    assert.match(report.body, /CVSS 9\.0/);
    assert.match(report.body, /1\.0\.0, 1\.0\.1/);
  }
});

test('clean neutralises GitHub Actions workflow commands', () => {
  assert.ok(!clean('::error::boom').includes('::'));
  assert.ok(!clean('##[group]x').includes('##['));
  assert.ok(!clean('::add-mask::x').startsWith('::'));
});

// Every name OSV-Scanner 2.8.1 reads by default (checked against each extractor's
// FileRequired and against the scanner on sample files), and names it must not claim.
const READ_BY_SCANNER = [
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'go.mod',
  'Cargo.lock', 'gradle.lockfile', 'buildscript-gradle.lockfile', 'pom.xml', 'a/b.pom',
  'gradle/verification-metadata.xml', 'packages.lock.json', 'packages.config', 'Directory.Packages.props',
  'Directory.Build.props', 'packages/aid-dotnet/Directory.Build.props', 'App.csproj', 'App.vbproj',
  'App.fsproj', 'App.deps.json', 'poetry.lock', 'uv.lock', 'pdm.lock', 'Pipfile.lock', 'pylock.toml',
  'pylock.dev.toml', 'requirements.txt', 'dev-requirements.txt', 'requirements-dev.txt',
  'prod.requirements.txt', 'composer.lock', 'Gemfile.lock', 'gems.locked', 'mix.lock', 'pubspec.lock',
  'package_config.json', 'renv.lock', 'conan.lock', 'cabal.project.freeze', 'stack.yaml.lock',
  'Package.resolved', 'osv-scanner-custom.json', 'a.cdx.json', 'a.cdx.xml', 'bom.json', 'bom.xml',
  'BOM.JSON', 'a.spdx', 'a.spdx.json', 'b.spdx.yml', 'c.spdx.rdf', 'd.spdx.xml', 'x/y/App.spdx.json',
];
const TOUCH_ONLY = [
  'package.json', 'packages/aid/package.json', 'pnpm-workspace.yaml', 'bun.lockb', 'deno.lock',
  'go.sum', 'Cargo.toml', 'pyproject.toml', 'Pipfile', 'build.gradle', 'build.gradle.kts',
  'settings.gradle', 'libs.versions.toml', 'osv-scanner.toml', 'Shared.props', 'Shared.targets',
  'vendor/zlib/zlib.c', 'third_party/x.h', 'var/lib/dpkg/status', 'lib/apk/db/installed',
];
const IRRELEVANT = [
  'README.md', 'src/index.ts', 'requirements.in', 'docs/requirements.md', 'other/verification-metadata.xml',
  'notes.spdx.txt', 'e.spdx.json.bak', 'bomb.json', 'src/vendor.c', 'a.cdx.txt',
];

test('file table: every name the scanner reads touches dependencies and is expected as a source', () => {
  for (const path of READ_BY_SCANNER) {
    assert.equal(touchesDependencies([path]), true, `touches ${path}`);
    assert.deepEqual(expectedSources([path]), [path], `expects ${path}`);
  }
});

test('file table: touch-only names trigger the scan but are not expected as sources', () => {
  for (const path of TOUCH_ONLY) {
    assert.equal(touchesDependencies([path]), true, `touches ${path}`);
    assert.deepEqual(expectedSources([path]), [], `does not expect ${path}`);
  }
});

test('file table: unrelated names do nothing, and node_modules lockfiles are not expected', () => {
  for (const path of IRRELEVANT) assert.equal(touchesDependencies([path]), false, path);
  assert.deepEqual(expectedSources(['node_modules/x/package-lock.json', 'a/node_modules/pnpm-lock.yaml']), []);
  assert.equal(touchesDependencies(['node_modules/x/package-lock.json']), true);
});
