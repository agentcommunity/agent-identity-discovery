import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { MANAGED_COMMENT, plannedNames, purge } from './purge-managed-dns.mjs';

const zone = 'example.com';
const plan = (names, comment = MANAGED_COMMENT) => ({
  planned_values: {
    root_module: { resources: names.map((name) => ({ type: 'cloudflare_record', values: { name, comment } })) },
  },
});
const record = (id, name, extra = {}) => ({ id, type: 'TXT', name, content: `v=aid2 ${id}`, ...extra });

function fakeCloudflare(pages, { failDelete } = {}) {
  const deleted = [];
  const fetchImpl = async (url, { method }) => {
    const reply = (status, body) => new Response(JSON.stringify(body), { status });
    if (method === 'DELETE') {
      if (failDelete) return reply(403, { success: false, errors: [{ message: 'denied' }] });
      deleted.push(url.split('/').at(-1));
      return reply(200, { success: true });
    }
    const page = Number(new URL(url).searchParams.get('page'));
    return reply(200, { success: true, result: pages[page - 1], result_info: { total_pages: pages.length } });
  };
  return { deleted, fetchImpl };
}

function run(pages, options = {}) {
  const api = fakeCloudflare(pages, options);
  const lines = [];
  const result = purge({
    plan: options.plan ?? plan(['_agent', '_agent.simple']),
    zone,
    zoneId: 'z',
    token: 't',
    remove: options.remove ?? true,
    fetchImpl: api.fetchImpl,
    log: (line) => lines.push(line),
  });
  return { ...api, lines, result };
}

test('deletes planned names, duplicates and labelled leftovers, across pages', async () => {
  const { deleted, result } = run([
    [record('apex', '_agent.example.com'), record('a', '_agent.simple.example.com')],
    [
      record('b', '_agent.simple.example.com'),
      record('old', '_agent.retired.example.com', { comment: MANAGED_COMMENT }),
      record('spf', 'example.com'),
      record('other', 'x_agent.example.com'),
    ],
  ]);
  await result;
  assert.deepEqual(deleted, ['apex', 'a', 'b', 'old']);
});

test('one unknown record stops everything and is named with its content', async () => {
  const { deleted, lines, result } = run([
    [record('a', '_agent.simple.example.com')],
    [record('hand', '_agent.partner.example.com', { comment: 'added by hand' })],
  ]);
  await assert.rejects(result, /_agent\.partner\.example\.com.*Nothing was deleted/);
  assert.deepEqual(deleted, []);
  assert.ok(lines.includes('UNKNOWN  _agent.partner.example.com  v=aid2 hand'));
});

test('without --delete nothing is deleted, and unknown records still fail', async () => {
  const clean = run([[record('a', '_agent.simple.example.com')]], { remove: false });
  await clean.result;
  assert.deepEqual(clean.deleted, []);
  await assert.rejects(run([[record('h', '_agent.hand.example.com')]], { remove: false }).result, /not in Terraform/);
});

test('an empty or unlabelled plan stops before any delete', async () => {
  for (const bad of [{}, plan([]), plan(['_agent.simple'], null)]) {
    const { deleted, result } = run([[record('a', '_agent.simple.example.com')]], { plan: bad });
    await assert.rejects(result);
    assert.deepEqual(deleted, []);
  }
});

test('a refused delete fails the run', async () => {
  const { result } = run([[record('a', '_agent.simple.example.com')]], { failDelete: true });
  await assert.rejects(result, /HTTP 403 denied/);
});

test('names are compared without case', () => {
  assert.ok(plannedNames(plan(['_agent.Simple']), zone).has('_agent.simple.example.com'));
});

test('the label is the one Terraform writes', () => {
  const main = readFileSync(new URL('../showcase/terraform/main.tf', import.meta.url), 'utf8');
  assert.ok(main.includes(`managed_comment = "${MANAGED_COMMENT}"`));
  assert.match(main, /comment = local\.managed_comment/);
});
