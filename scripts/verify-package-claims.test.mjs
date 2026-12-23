import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { join, resolve } from 'node:path';
import { readPythonWheelLicense } from './package-claim-archive.mjs';

const repoRoot = resolve(import.meta.dirname, '..');
const verifier = readFileSync(join(repoRoot, 'scripts/verify-package-claims.mjs'), 'utf8');
const pythonReadme = readFileSync(join(repoRoot, 'packages/aid-py/README.md'), 'utf8');

function createWheel(entries) {
  const directory = mkdtempSync(join(tmpdir(), 'aid-wheel-license-fixture-'));
  const archive = join(directory, 'fixture.whl');
  const encodedEntries = Buffer.from(JSON.stringify(entries)).toString('base64');
  const script = [
    'import base64, json, sys, zipfile',
    'entries = json.loads(base64.b64decode(sys.argv[2]))',
    'with zipfile.ZipFile(sys.argv[1], "w") as archive:',
    '    for name, contents in entries:',
    '        archive.writestr(name, contents)',
  ].join('\n');
  execFileSync('python3', ['-c', script, archive, encodedEntries], { stdio: 'pipe' });
  return { archive, directory };
}

function withWheel(entries, callback) {
  const fixture = createWheel(entries);
  try {
    callback(fixture.archive);
  } finally {
    rmSync(fixture.directory, { recursive: true, force: true });
  }
}

function hashTree(directory) {
  const hash = createHash('sha256');
  function visit(relativePath) {
    const absolutePath = join(directory, relativePath);
    const entries = readdirSync(absolutePath, { withFileTypes: true }).sort(function (left, right) {
      return left.name.localeCompare(right.name);
    });
    for (const entry of entries) {
      const childRelativePath = join(relativePath, entry.name);
      const childAbsolutePath = join(directory, childRelativePath);
      if (entry.isDirectory()) {
        hash.update(`directory:${childRelativePath}\n`);
        visit(childRelativePath);
      } else {
        const contents = readFileSync(childAbsolutePath);
        hash.update(`file:${childRelativePath}:${statSync(childAbsolutePath).mode}:${contents.length}\n`);
        hash.update(contents);
      }
    }
  }
  visit('.');
  return hash.digest('hex');
}

const blocker = join(repoRoot, 'scripts/test-support/block-live-domain.cjs');

function runUnderBlocker(command, args, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'aid-block-live-domain-'));
  const attempts = join(directory, 'attempts.log');
  try {
    const result = spawnSync(command, args, {
      cwd: repoRoot,
      encoding: 'utf8',
      ...options,
      env: { ...process.env, NODE_OPTIONS: `--require ${blocker}`, BLOCK_LOG: attempts },
    });
    return { result, attempts: existsSync(attempts) ? readFileSync(attempts, 'utf8') : '' };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// Positive controls: each path the blocker claims to cover must be caught, or a clean log proves nothing.
const blockerControls = {
  'dns.lookup': "require('node:dns').lookup('x.agentcommunity.org', () => {})",
  'dns.resolve': "require('node:dns').resolve('x.agentcommunity.org', 'TXT', () => {})",
  'dns.resolveTxt': "require('node:dns').resolveTxt('_agent.agentcommunity.org', () => {})",
  'dns.promises.resolveTxt': "require('node:dns').promises.resolveTxt('_agent.agentcommunity.org').catch(() => {})",
  'dns.Resolver.resolveTxt': "new (require('node:dns').Resolver)().resolveTxt('_agent.agentcommunity.org', () => {})",
  'dns.promises.Resolver.resolveTxt': "new (require('node:dns').promises.Resolver)().resolveTxt('_agent.agentcommunity.org').catch(() => {})",
  fetch: "fetch('https://aid.agentcommunity.org/').catch(() => {})",
  'https.request': "try { require('node:https').request('https://agentcommunity.org/x') } catch {}",
  'net.connect': "try { require('node:net').connect({ host: 'agentcommunity.org', port: 80 }).on('error', () => {}) } catch {}",
  'https GET dns packet (base64url in path)':
    "const w = Buffer.concat([Buffer.from([14]), Buffer.from('agentcommunity'), Buffer.from([3]), Buffer.from('org'), Buffer.from([0])]); try { require('node:https').request({ hostname: '127.0.0.1', path: '/dns-query?dns=' + w.toString('base64url') }).on('error', () => {}) } catch {}",
  'http POST dns packet (body)':
    "const w = Buffer.concat([Buffer.from([14]), Buffer.from('agentcommunity'), Buffer.from([3]), Buffer.from('org'), Buffer.from([0])]); const r = require('node:http').request({ hostname: '127.0.0.1', port: 1, method: 'POST' }); r.on('error', () => {}); r.end(w)",
  'dgram.send (wire form)':
    "const s = require('node:dgram').createSocket('udp4'); const name = Buffer.concat([Buffer.from([14]), Buffer.from('agentcommunity'), Buffer.from([3]), Buffer.from('org'), Buffer.from([0])]); try { s.send(name, 53, '127.0.0.1') } catch {} s.close()",
};

for (const [path, code] of Object.entries(blockerControls)) {
  test(`live-domain blocker catches ${path}`, () => {
    const { result, attempts } = runUnderBlocker('node', ['-e', code]);
    assert.equal(result.status, 0, result.stderr);
    assert.notEqual(attempts, '', `${path} was not logged`);
  });
}

// Each test that needs the aid build output builds it, so a fresh checkout passes in any order.
function buildAid() {
  execFileSync('pnpm', ['-C', join(repoRoot, 'packages/aid'), 'build'], { cwd: repoRoot, stdio: 'pipe' });
}

// dns-query sends the packet over DNS-over-HTTPS to the resolver address, so only the packet carries the name.
test('live-domain blocker catches the SDK DNS client (dns-query)', () => {
  buildAid();
  const script =
    "require('./packages/aid/dist/index.cjs').discover('agentcommunity.org', { wellKnownFallback: false, timeout: 1500 }).catch(() => {})";
  const { attempts } = runUnderBlocker('node', ['-e', script]);
  assert.match(attempts, /^https?\.(request|get|ClientRequest\.\w+) /m);
});

// Look-alikes must pass: only the domain and its subdomains are blocked. The lookup is replaced so
// nothing leaves the machine.
test('live-domain blocker ignores look-alike names in hosts and in DNS packets', () => {
  const code = [
    "const lookup = (host, options, callback) => callback(null, '127.0.0.1', 4);",
    "const wire = (label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label), Buffer.from([3]), Buffer.from('org'), Buffer.from([0])]);",
    "const udp = require('node:dgram').createSocket('udp4');",
    "udp.send(wire('notagentcommunity'), 9, '127.0.0.1', () => udp.close());",
    "const tail = Buffer.concat([wire('agentcommunity').subarray(0, -1), Buffer.from([7]), Buffer.from('example'), Buffer.from([3]), Buffer.from('com'), Buffer.from([0])]);",
    "const udp2 = require('node:dgram').createSocket('udp4'); udp2.send(tail, 9, '127.0.0.1', () => udp2.close());",
    "require('node:net').connect({ host: 'notagentcommunity.org', port: 1, lookup }).on('error', () => {});",
    "require('node:http').get('http://agentcommunity.org.example.com:1/', { lookup }).on('error', () => {});",
  ].join('\n');
  const { result, attempts } = runUnderBlocker('node', ['-e', code]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(attempts, '');
});

test('live-domain blocker ignores other names', () => {
  const code = "require('node:dns').lookup('localhost', () => {}); fetch('http://127.0.0.1:1/').catch(() => {})";
  const { attempts } = runUnderBlocker('node', ['-e', code]);
  assert.equal(attempts, '');
});

// Node and the doctor CLI run under the blocker. The Python wheel runs in its own interpreter, so it
// is covered separately: its resolver is replaced and rejects any name except the fixture domain
// (asserted statically below and enforced by the verifier at run time).
// One full run proves three things: it passes, it never contacts agentcommunity.org, and it leaves
// a prior aid build output as it found it.
test('verifier passes with agentcommunity.org blocked, never contacts it, and preserves the aid build output', () => {
  const packageDirectory = join(repoRoot, 'packages/aid');
  const distDirectory = join(packageDirectory, 'dist');
  buildAid();
  const before = hashTree(distDirectory);
  const { result, attempts } = runUnderBlocker('node', ['scripts/verify-package-claims.mjs']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(attempts, '');
  assert.equal(hashTree(distDirectory), before);
});

test('verifier passes no agentcommunity.org domain to any discover or check call', () => {
  assert.doesNotMatch(verifier, /discover\([^)]*productionDomain/);
  assert.doesNotMatch(verifier, /'check',\s*productionDomain/);
  assert.doesNotMatch(verifier, /discover\(['"`][^'"`]*agentcommunity\.org/);
  assert.match(verifier, /AID_ALLOW_INSECURE_WELL_KNOWN=1/);
  assert.match(verifier, /importlib\.import_module\('aid_py\.discover'\)/);
  assert.match(verifier, /_query_txt_record = /);
  assert.match(verifier, /discover_module\.discover\('\$\{fixtureDomain\}'\)/);
  assert.match(verifier, /unexpected DNS query/);
});

test('reads the exact wheel license bytes from each supported setuptools layout', () => {
  const expectedLicense = 'MIT fixture license\n';
  for (const licenseEntry of [
    'aid_discovery-2.1.1.dist-info/LICENSE',
    'aid_discovery-2.1.1.dist-info/licenses/LICENSE',
  ]) {
    withWheel([[licenseEntry, expectedLicense]], (archive) => {
      assert.equal(readPythonWheelLicense(archive), expectedLicense);
    });
  }
});

test('rejects a wheel with no supported license entry', () => {
  withWheel([['aid_discovery-2.1.1.dist-info/METADATA', 'Name: aid-discovery\n']], (archive) => {
    assert.throws(() => readPythonWheelLicense(archive), /expected exactly one supported wheel license entry/);
  });
});

test('rejects wheel license entries that are duplicate or ambiguous', () => {
  const layouts = [
    [
      ['aid_discovery-2.1.1.dist-info/LICENSE', 'first\n'],
      ['aid_discovery-2.1.1.dist-info/LICENSE', 'second\n'],
    ],
    [
      ['aid_discovery-2.1.1.dist-info/LICENSE', 'legacy\n'],
      ['aid_discovery-2.1.1.dist-info/licenses/LICENSE', 'pep-639\n'],
    ],
  ];
  for (const entries of layouts) {
    withWheel(entries, (archive) => {
      assert.throws(() => readPythonWheelLicense(archive), /expected exactly one supported wheel license entry/);
    });
  }
});

test('verifier isolates all pip operations and builds npm artifacts outside the checkout', () => {
  assert.match(verifier, /--isolated/);
  assert.match(verifier, /copyNpmPackageSources/);
  assert.match(verifier, /const npmPackages = \['aid', 'aid-engine', 'aid-doctor'\]/);
  assert.match(verifier, /symlinkSync\(join\(repoRoot, 'node_modules'\), join\(temporaryRoot, 'node_modules'\), 'dir'\)/);
  assert.match(verifier, /copyPackageWorkspace/);
  assert.match(verifier, /NPM_CONFIG_USERCONFIG/);
  assert.match(verifier, /PIP_CONFIG_FILE/);
  assert.match(verifier, /const \{ env: _ignoredEnvironment, \.\.\.runOptions \} = options;/);
  assert.match(verifier, /\.\.\.runOptions,\s*env: registrySafeEnvironment\(\)/);
  assert.doesNotMatch(verifier, /refusing to overwrite pre-existing/);
});

test('verifier checks packed README, license, and metadata bytes', () => {
  assert.match(verifier, /readTarEntry/);
  assert.match(verifier, /readPythonArchiveEntry/);
  assert.match(verifier, /assertPackagedReadme/);
  assert.match(verifier, /assertPackagedLicense/);
  assert.match(verifier, /assertPackagedMetadata/);
});

test('Python package documents the real agentcommunity.org production endpoint', () => {
  assert.match(pythonReadme, /https:\/\/agentcommunity\.org\/mcp/);
  assert.doesNotMatch(pythonReadme, /https:\/\/api\.supabase\.com\/mcp/);
});

test('Python package documents the immutable-version release gate', () => {
  assert.match(pythonReadme, /2\.1\.1 is immutable/);
  assert.match(pythonReadme, /next `aid-discovery` patch version/);
  assert.match(pythonReadme, /coordinate PAGE/);
});
