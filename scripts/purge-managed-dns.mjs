#!/usr/bin/env node
// Clears the way for a showcase `terraform apply`, which starts from an empty state on every run.
// It deletes the live `_agent.*` TXT records that Terraform owns and refuses to delete anything
// when it finds one that Terraform does not own.
//
// Usage: node scripts/purge-managed-dns.mjs --plan plan.json --zone example.com [--delete]
// Without --delete it only reports. Needs CLOUDFLARE_API_TOKEN and CF_ZONE_ID.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// Same text as `managed_comment` in showcase/terraform/main.tf.
export const MANAGED_COMMENT = 'Managed by showcase/terraform';

/** Full names of the TXT records in the output of `terraform show -json <plan>`. */
export function plannedNames(plan, zone) {
  const records = (plan.planned_values?.root_module?.resources ?? []).filter(
    ({ type }) => type === 'cloudflare_record',
  );
  if (records.length === 0) throw new Error('The Terraform plan has no DNS records.');
  for (const { values } of records) {
    if (values.comment !== MANAGED_COMMENT) {
      throw new Error(`Planned record ${values.name} lacks the comment "${MANAGED_COMMENT}".`);
    }
  }
  return new Set(records.map(({ values }) => `${values.name}.${zone}`.toLowerCase()));
}

/** Terraform owns a record when it is about to create that name, or when it labelled the record. */
export function classify(live, planned) {
  const agent = live.filter(({ type, name }) => type === 'TXT' && name.startsWith('_agent.'));
  const owned = ({ name, comment }) => planned.has(name.toLowerCase()) || comment === MANAGED_COMMENT;
  return { managed: agent.filter(owned), unknown: agent.filter((record) => !owned(record)) };
}

async function call(url, token, fetchImpl, method = 'GET') {
  const response = await fetchImpl(url, { method, headers: { Authorization: `Bearer ${token}` } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success === false) {
    const reason = (body.errors ?? []).map(({ message }) => message).join('; ');
    throw new Error(`Cloudflare ${method} failed: HTTP ${response.status} ${reason}`.trim());
  }
  return body;
}

export async function purge({ plan, zone, zoneId, token, remove, fetchImpl = fetch, log = console.log }) {
  const planned = plannedNames(plan, zone);
  const base = `https://api.cloudflare.com/client/v4/zones/${zoneId}/dns_records`;

  // Read every page before the first delete: deleting shifts later pages.
  const live = [];
  for (let page = 1, pages = 1; page <= pages; page += 1) {
    const body = await call(`${base}?type=TXT&per_page=100&page=${page}`, token, fetchImpl);
    if (!Array.isArray(body.result)) throw new Error('Cloudflare returned no record list.');
    live.push(...body.result);
    pages = body.result_info?.total_pages ?? 1;
  }

  const { managed, unknown } = classify(live, planned);
  for (const { name, content } of managed) log(`managed  ${name}  ${content}`);
  for (const { name, content } of unknown) log(`UNKNOWN  ${name}  ${content}`);
  if (unknown.length > 0) {
    throw new Error(
      `${unknown.length} live _agent.* record(s) are not in Terraform: ${unknown.map(({ name }) => name).join(', ')}. ` +
        'Nothing was deleted. Add each one to production_records in showcase/terraform/main.tf, or delete it in Cloudflare.',
    );
  }
  if (!remove) {
    log(`Would delete ${managed.length} managed record(s).`);
    return { deleted: 0 };
  }
  for (const { id } of managed) await call(`${base}/${id}`, token, fetchImpl, 'DELETE');
  log(`Deleted ${managed.length} managed record(s).`);
  return { deleted: managed.length };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: { plan: { type: 'string' }, zone: { type: 'string' }, delete: { type: 'boolean', default: false } },
  });
  const { CLOUDFLARE_API_TOKEN: token, CF_ZONE_ID: zoneId } = process.env;
  try {
    if (!values.plan || !values.zone) throw new Error('--plan and --zone are required.');
    if (!token || !zoneId) throw new Error('CLOUDFLARE_API_TOKEN and CF_ZONE_ID are required.');
    const plan = JSON.parse(readFileSync(values.plan, 'utf8'));
    await purge({ plan, zone: values.zone, zoneId, token, remove: values.delete });
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
