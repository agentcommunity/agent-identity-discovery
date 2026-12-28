#!/usr/bin/env node
// Live checks: probes of real DNS and endpoints. Not a required check; a schedule runs it
// and reports failures once through scripts/report-issue.mjs.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(import.meta.dirname, '..');
const apexDomain = 'agentcommunity.org';
const apexUri = `https://${apexDomain}/mcp`;
const dnsDomains = ['members', 'dmv', 'ucp', 'graphql', 'simple'].map((name) => `${name}.${apexDomain}`);
const doctorDomains = ['ucp', 'graphql'].map((name) => `${name}.${apexDomain}`);
const probeTimeoutMs = 15_000;
const reportTitle = 'Live checks are failing';
const maxErrorLength = 500;

function defaultSleep(milliseconds) {
  return new Promise((done) => setTimeout(done, milliseconds));
}

function describeError(error) {
  const message = error instanceof Error ? error.message : String(error);
  const flat = message.replace(/\s+/g, ' ').trim() || 'unknown error';
  return flat.length > maxErrorLength ? `${flat.slice(0, maxErrorLength)}...` : flat;
}

/**
 * Run every probe, retrying each up to `attempts` times. One probe's failure never stops the others.
 * @param {Array<{ name: string, run: () => Promise<void> }>} probes
 * @returns {Promise<Array<{ name: string, ok: boolean, attempts: number, error: string | null }>>}
 */
export async function runProbes(probes, { attempts = 3, delayMs = 10_000, sleep = defaultSleep } = {}) {
  const results = [];
  for (const probe of probes) {
    let error = null;
    let used = 0;
    let ok = false;
    while (used < attempts && !ok) {
      if (used > 0) await sleep(delayMs);
      used += 1;
      try {
        await probe.run();
        ok = true;
        error = null;
      } catch (caught) {
        error = describeError(caught);
      }
    }
    results.push({ name: probe.name, ok, attempts: used, error });
  }
  return results;
}

/**
 * Build the issue payload. The body names probes and error messages only.
 * @returns {{ ok: boolean, title: string, body: string }}
 */
export function toReport(results) {
  const failed = results.filter((result) => !result.ok);
  if (failed.length === 0) {
    return { ok: true, title: reportTitle, body: `All ${results.length} live probes passed.` };
  }
  const lines = failed.map((result) => `- \`${result.name}\` failed after ${result.attempts} attempt(s): ${result.error}`);
  const body = [
    `${failed.length} of ${results.length} live probes failed.`,
    '',
    ...lines,
    '',
    'Each probe was retried before it was counted as failed.',
  ].join('\n');
  return { ok: false, title: reportTitle, body };
}

async function loadSdk() {
  try {
    return await import(pathToFileURL(resolve(repoRoot, 'packages/aid/dist/index.js')).href);
  } catch (error) {
    throw new Error(`built SDK not available (run "pnpm -C packages/aid build"): ${describeError(error)}`);
  }
}

function runCommand(command, args, { env = {} } = {}) {
  return new Promise((done, reject) => {
    const child = spawn(command, args, { cwd: repoRoot, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), probeTimeoutMs * 2);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code) => {
      clearTimeout(timer);
      done({ code, output });
    });
  });
}

function lastLines(text, count = 3) {
  return text.trim().split(/\r?\n/).slice(-count).join(' | ');
}

async function expectDnsRecord(domain, expectedUri) {
  const { discover } = await loadSdk();
  const result = await discover(domain, { wellKnownFallback: false, timeout: probeTimeoutMs });
  const expectedQueryName = `_agent.${domain}`;
  if (result.queryName !== expectedQueryName) {
    throw new Error(`expected a DNS answer for ${expectedQueryName}, got ${result.queryName}`);
  }
  if (expectedUri && result.record.uri !== expectedUri) {
    throw new Error(`expected ${expectedUri}, got ${result.record.uri}`);
  }
}

async function expectWellKnownRecord(domain, expectedUri) {
  const { AidRecordValidator, canonicalizeRaw } = await loadSdk();
  const url = `https://${domain}/.well-known/agent`;
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(probeTimeoutMs) });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  const record = AidRecordValidator.validate(canonicalizeRaw(await response.json()));
  if (record.uri !== expectedUri) throw new Error(`expected ${expectedUri}, got ${record.uri}`);
}

async function expectDoctorCheck(domain) {
  const cli = resolve(repoRoot, 'packages/aid-doctor/dist/cli.js');
  const { code, output } = await runCommand(
    process.execPath,
    ['--no-warnings', cli, 'check', domain, '--timeout', String(probeTimeoutMs)],
    { env: { AID_SKIP_SECURITY: '1' } },
  );
  if (code !== 0) throw new Error(`aid-doctor check exited with code ${code}: ${lastLines(output)}`);
}

async function expectPythonDiscovery(domain, expectedUri) {
  const python = process.env.AID_LIVE_CHECK_PYTHON || 'python3';
  const script = [
    'import sys',
    'try:',
    '    from aid_py import discover',
    'except ImportError as error:',
    '    sys.exit("aid-discovery is not importable: " + str(error))',
    'record, _ = discover(sys.argv[1], well_known_fallback=False)',
    'print(record["uri"])',
  ].join('\n');
  const { code, output } = await runCommand(python, ['-c', script, domain]);
  if (code !== 0) throw new Error(`python probe exited with code ${code}: ${lastLines(output)}`);
  const uri = output.trim().split(/\r?\n/).pop();
  if (uri !== expectedUri) throw new Error(`expected ${expectedUri}, got ${uri}`);
}

export function defaultProbes() {
  return [
    { name: `dns ${apexDomain}`, run: () => expectDnsRecord(apexDomain, apexUri) },
    { name: `well-known ${apexDomain}`, run: () => expectWellKnownRecord(apexDomain, apexUri) },
    ...dnsDomains.map((domain) => ({ name: `dns ${domain}`, run: () => expectDnsRecord(domain) })),
    ...doctorDomains.map((domain) => ({ name: `doctor ${domain}`, run: () => expectDoctorCheck(domain) })),
    { name: `python discover ${apexDomain}`, run: () => expectPythonDiscovery(apexDomain, apexUri) },
  ];
}

async function main(argv) {
  const reportIndex = argv.indexOf('--report');
  const reportPath = reportIndex === -1 ? undefined : argv[reportIndex + 1];
  if (reportIndex !== -1 && !reportPath) {
    console.error('--report needs a file path');
    return 2;
  }
  const results = await runProbes(defaultProbes());
  for (const result of results) {
    console.log(`${result.ok ? 'ok  ' : 'FAIL'} ${result.name} (${result.attempts} attempt(s))${result.error ? `: ${result.error}` : ''}`);
  }
  const report = toReport(results);
  if (reportPath) writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  return report.ok ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exitCode = await main(process.argv.slice(2));
}
