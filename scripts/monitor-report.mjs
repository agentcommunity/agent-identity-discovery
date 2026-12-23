#!/usr/bin/env node
// Settles the report of a scheduled job before scripts/report-issue.mjs reads it, so a
// monitor that breaks is reported instead of staying silent.
//
//   node scripts/monitor-report.mjs --report <file> --name <name> --status <job status>
//
// A job that writes its own report must have written a valid one. For a job that writes
// none, add --status-is-result: its status is then the result.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { checkReport } from './report-issue.mjs';

function isValid(report) {
  try {
    checkReport(report);
    return true;
  } catch {
    return false;
  }
}

/** The report to publish, given what the job wrote (or null) and how the job ended. */
export function finalReport(existing, { name, status, statusIsResult, runUrl }) {
  const passed = status === 'success';
  if (statusIsResult && status !== 'cancelled') {
    return passed
      ? { ok: true, title: `${name} failed`, body: `${name} passed.` }
      : { ok: false, title: `${name} failed`, body: `The run ended with status "${status}".\n\nRun: ${runUrl}` };
  }
  if (isValid(existing)) {
    if (!existing.ok) return { ...existing, body: `${existing.body}\n\nRun: ${runUrl}` };
    if (passed) return existing;
  }
  return {
    ok: false,
    title: `${name}: the monitor itself did not finish`,
    body: `The run ended with status "${status}" and no usable result, so nothing is known about what it watches.\n\nRun: ${runUrl}`,
  };
}

function readReport(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function main() {
  const { values } = parseArgs({
    options: {
      report: { type: 'string' },
      name: { type: 'string' },
      status: { type: 'string' },
      'status-is-result': { type: 'boolean', default: false },
    },
  });
  const { report: file, name, status } = values;
  if (!file || !name || !status) {
    throw new Error('usage: monitor-report.mjs --report <file> --name <name> --status <status> [--status-is-result]');
  }
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env;
  const runUrl = `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`;
  const options = { name, status, statusIsResult: values['status-is-result'], runUrl };
  const report = finalReport(readReport(file), options);
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`${name}: ${report.ok ? 'ok' : report.title}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
