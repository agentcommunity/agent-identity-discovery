// Rules the workflows must keep. .github/CI.md explains why.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

const repoRoot = resolve(import.meta.dirname, '..');
const directory = join(repoRoot, '.github/workflows');
const workflows = readdirSync(directory)
  .filter((file) => /\.ya?ml$/.test(file))
  .map((file) => ({ file, ...parse(readFileSync(join(directory, file), 'utf8')) }));

const requiredChecks = [
  'java',
  'rust',
  'go',
  'dotnet',
  'parity',
  'python',
  'build',
  ...['javascript-typescript', 'go', 'python', 'java', 'csharp'].map(
    (language) => `Security Scanning (${language})`,
  ),
];

// Actions that were unpinned before the pinning rule. Do not add to this list; pin instead.
const unpinnedBeforeRule = new Set([
  'ci-docs-authority.yml pnpm/action-setup@v4',
  'ci-java.yml gradle/actions/wrapper-validation@v3',
  'ci-parity.yml pnpm/action-setup@v4',
  'ci-rust.yml Swatinem/rust-cache@v2',
  'ci-rust.yml dtolnay/rust-toolchain@stable',
  'ci-typescript.yml pnpm/action-setup@v4',
  'release.yml pnpm/action-setup@v4',
  'release.yml pypa/gh-action-pypi-publish@release/v1',
  'security.yml CycloneDX/gh-node-module-generatebom@v1',
  'security.yml github/codeql-action/analyze@v3',
  'security.yml github/codeql-action/autobuild@v3',
  'security.yml github/codeql-action/init@v3',
  'security.yml pnpm/action-setup@v4',
  'security.yml trufflesecurity/trufflehog@v3.90.0',
  'showcase-dns.yml hashicorp/setup-terraform@v4',
]);

function triggers(workflow) {
  if (typeof workflow.on === 'string') return { [workflow.on]: null };
  if (Array.isArray(workflow.on)) return Object.fromEntries(workflow.on.map((name) => [name, null]));
  return workflow.on;
}

function runsOnPullRequests(workflow) {
  return ['pull_request', 'pull_request_target'].some((name) => name in triggers(workflow));
}

const jobs = workflows.flatMap((workflow) =>
  Object.entries(workflow.jobs).map(([id, job]) => ({ workflow, id, job, label: `${workflow.file} ${id}` })),
);
const steps = jobs.flatMap((entry) => (entry.job.steps ?? []).map((step) => ({ ...entry, step })));

/** With no `permissions`, the token gets the repository default, which is write. */
function canWriteIssues({ workflow, job }) {
  const permissions = job.permissions ?? workflow.permissions ?? 'write-all';
  return permissions === 'write-all' || permissions?.issues === 'write';
}

/** Splits an expression on an operator that is outside parentheses. */
function splitTopLevel(expression, operator) {
  const parts = [''];
  let depth = 0;
  for (let index = 0; index < expression.length; index += 1) {
    if (depth === 0 && expression.startsWith(operator, index)) {
      parts.push('');
      index += operator.length - 1;
      continue;
    }
    if (expression[index] === '(') depth += 1;
    if (expression[index] === ')') depth -= 1;
    parts[parts.length - 1] += expression[index];
  }
  return parts.map((part) => part.trim());
}

/** True when the condition can only hold for a schedule or workflow_dispatch event. */
function excludesPullRequests(condition) {
  const expression = String(condition ?? '')
    .trim()
    .replace(/^\$\{\{([\s\S]*)\}\}$/, '$1')
    .trim();
  const either = splitTopLevel(expression, '||');
  if (either.length > 1) return either.every(excludesPullRequests);
  const all = splitTopLevel(expression, '&&');
  if (all.length > 1) return all.some(excludesPullRequests);
  if (expression.startsWith('(') && expression.endsWith(')')) {
    return excludesPullRequests(expression.slice(1, -1));
  }
  return /^github\.event_name == '(schedule|workflow_dispatch)'$/.test(expression);
}

/** The check names GitHub shows for a job, with matrix values filled in. */
function checkNames({ id, job }) {
  const name = String(job.name ?? id);
  const [axis] = Object.entries(job.strategy?.matrix ?? {});
  if (!axis) return [name];
  const [key, values] = axis;
  const placeholder = `\${{ matrix.${key} }}`;
  return values.map((value) =>
    name.includes(placeholder) ? name.replace(placeholder, value) : `${name} (${value})`,
  );
}

test('the pull request condition check accepts only conditions that exclude pull requests', () => {
  for (const condition of [
    "github.event_name == 'schedule'",
    "${{ always() && github.event_name == 'schedule' }}",
    "always() && (github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')",
  ]) {
    assert.equal(excludesPullRequests(condition), true, condition);
  }
  for (const condition of [
    undefined,
    'always()',
    "github.event_name != 'push'",
    "always() || github.event_name == 'schedule'",
    "github.event_name == 'schedule' || github.event_name == 'pull_request'",
  ]) {
    assert.equal(excludesPullRequests(condition), false, String(condition));
  }
});

test('no pull request workflow runs the live checks', () => {
  for (const { workflow, step, label } of steps) {
    if (!runsOnPullRequests(workflow)) continue;
    assert.doesNotMatch(step.run ?? '', /live[:-]check/, label);
  }
});

test('no job that a pull request can start may write issues', () => {
  for (const entry of jobs) {
    if (!runsOnPullRequests(entry.workflow) || !canWriteIssues(entry)) continue;
    assert.ok(
      excludesPullRequests(entry.job.if),
      `${entry.label}: declare permissions without issues: write, or limit the job to schedule or workflow_dispatch`,
    );
  }
});

test('every required check still runs on every pull request to main', () => {
  const names = jobs
    .filter(({ workflow, job }) => {
      const trigger = triggers(workflow);
      if (!('pull_request' in trigger) || job.if !== undefined) return false;
      const { branches, paths, 'paths-ignore': ignored } = trigger.pull_request ?? {};
      return (!branches || branches.includes('main')) && !paths && !ignored;
    })
    .flatMap(checkNames);
  for (const check of requiredChecks) {
    assert.equal(names.filter((name) => name === check).length, 1, `required check "${check}"`);
  }
});

test('actions from outside actions/* are pinned to a commit', () => {
  for (const { workflow, step } of steps) {
    if (!step.uses || /^(actions\/|\.\/)/.test(step.uses)) continue;
    if (unpinnedBeforeRule.has(`${workflow.file} ${step.uses}`)) continue;
    assert.match(step.uses, /@[0-9a-f]{40}$/, `${workflow.file}: ${step.uses}`);
  }
});

test('Node and Go versions come from one file each', () => {
  const read = (file) => readFileSync(join(repoRoot, file), 'utf8').trim();
  assert.equal(read('.node-version'), read('.nvmrc'));
  for (const { workflow, step, label } of steps) {
    // Publishing with npm OIDC needs a newer npm than Node 22 ships.
    if (step.uses?.startsWith('actions/setup-node@') && workflow.file !== 'release.yml') {
      assert.equal(step.with?.['node-version-file'], '.nvmrc', label);
      assert.equal(step.with['node-version'], undefined, label);
    }
    if (step.uses?.startsWith('actions/setup-go@')) {
      assert.equal(step.with?.['go-version-file'], 'packages/aid-go/go.mod', label);
      assert.equal(step.with['go-version'], undefined, label);
    }
  }
});

test('the dependency gate runs after CodeQL has uploaded', () => {
  const security = jobs.find(({ label }) => label === 'security.yml security').job.steps;
  const analyze = security.findIndex((step) => step.uses?.startsWith('github/codeql-action/analyze@'));
  const gate = security.findIndex((step) => step.run?.includes('dependency-policy.mjs diff'));
  assert.ok(analyze !== -1 && gate > analyze);
  assert.match(security[gate].if, /^github\.event_name == 'pull_request' && /);
  // HEAD is GitHub's merge commit. Its first parent is the exact main it was merged into;
  // pull_request.base.sha can be older, which would blame this change for main's commits.
  assert.match(security[gate].run, /diff --base "\$\(git rev-parse HEAD\^1\)"$/);
  // Downloading the scanner up front would let an outage fail a change with no dependency file.
  assert.doesNotMatch(JSON.stringify(security), /install-osv-scanner/);
  assert.doesNotMatch(JSON.stringify(security), /pnpm audit/);
});

test('every monitor is reported by a separate job, even when it never finished', () => {
  const labels = [];
  const reported = [];
  for (const { workflow, id, job, label } of jobs.filter(canWriteIssues)) {
    const monitor = job.needs;
    assert.equal(typeof monitor, 'string', `${label} must need exactly one job`);
    reported.push(`${workflow.file} ${monitor}`);
    assert.match(job.if, /^always\(\) && /, label);
    if (workflow.file === 'live-checks.yml') {
      // On a 6-hourly run the daily jobs are skipped, which is not a result.
      assert.ok(job.if.includes(`needs.${monitor}.result != 'skipped'`), label);
      assert.ok(job.if.includes("github.ref == 'refs/heads/main'"), label);
    }
    const run = job.steps.at(-1).run;
    assert.match(run, /monitor-report\.mjs[\s\S]*report-issue\.mjs/, label);
    assert.ok(run.includes(`--status '\${{ needs.${monitor}.result }}'`), label);
    labels.push(run.match(/--label (\S+)/)?.[1]);

    // A report handed over as an artifact must be sent after a failure and may be missing.
    const upload = workflow.jobs[monitor].steps.find((step) => step.uses?.startsWith('actions/upload-artifact@') && step.with.name.startsWith('report-'));
    const download = job.steps.find((step) => step.uses?.startsWith('actions/download-artifact@'));
    assert.equal(download?.with.name, upload?.with.name, label);
    assert.equal(run.includes('--status-is-result'), upload === undefined, label);
    if (upload) {
      assert.equal(upload.if, 'always()', label);
      assert.equal(download['continue-on-error'], true, label);
    }
    assert.notEqual(id, monitor);
  }
  assert.deepEqual(labels.sort(), ['ci-dependencies', 'ci-live', 'ci-macos', 'ci-security']);
  for (const { workflow, id, label } of jobs.filter((entry) => !canWriteIssues(entry))) {
    if (workflow.file === 'live-checks.yml') assert.ok(reported.includes(`${workflow.file} ${id}`), label);
  }
});

test('a push cannot cancel a waiting nightly security scan', () => {
  const security = workflows.find(({ file }) => file === 'security.yml');
  assert.match(security.concurrency.group, /github\.event_name/);
});

test('a job that names a schedule names one the workflow declares', () => {
  for (const { workflow, job, label } of jobs) {
    const declared = (triggers(workflow).schedule ?? []).map(({ cron }) => cron);
    for (const [, cron] of String(job.if ?? '').matchAll(/github\.event\.schedule == '([^']+)'/g)) {
      assert.ok(declared.includes(cron), `${label}: ${cron}`);
    }
  }
});
