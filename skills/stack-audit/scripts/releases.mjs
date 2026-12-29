import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

import { cliFailure } from './cli-error.mjs';

export const SERVICE_BASE = process.env.SHIPFOUNDRY_AUDIT_URL || 'https://shipfoundry.ai';
const namePattern = /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/;
const capital = /[A-Z]/;
const number = '(?:0|[1-9][0-9]*)';
const versionPattern = new RegExp('^' + [number, number, number].join('\\.') +
  '(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$');

export function packagesOnly(input) {
  if (!Array.isArray(input)) throw new Error('Expected a list of package names and versions.');
  const unique = new Map();
  for (const {name, version} of input) {
    const prerelease = typeof version === 'string' ? version.split('+')[0].split('-').slice(1).join('-') : '';
    if (typeof name !== 'string' || name.length > 214 || !namePattern.test(name) ||
        typeof version !== 'string' || version.length > 128 || !versionPattern.test(version) ||
        !version.split(/[+-]/)[0].split('.').every((part) => Number.isSafeInteger(Number(part))) ||
        prerelease.split('.').some((part) => /^0[0-9]+$/.test(part))) {
      throw new Error(`Every submitted package needs a valid npm name and exact semantic version: ${name}@${version}`);
    }
    unique.set(name + '@' + version, {name, version});
  }
  return [...unique.values()];
}

export function approvedPlan(input) {
  const packages = packagesOnly(input.packages);
  const core = packagesOnly(input.core);
  if (!packages.length || packages.length > 5000) throw new Error('Review a single stack of 1 to 5,000 pairs.');
  if (Buffer.byteLength(JSON.stringify({packages})) > 2 * 1024 * 1024) {
    throw new Error('The approved stack exceeds the service request byte limit.');
  }
  const approved = new Set(packages.map(({name, version}) => name + '@' + version));
  if (core.some(({name, version}) => !approved.has(name + '@' + version))) throw new Error('Core pairs must be in the reviewed stack.');
  return {packages, core};
}

export function serviceOrigin(base) {
  const url = new URL(base);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Use an HTTPS service origin or a loopback HTTP origin.');
  }
  return url.origin;
}

export function checkServiceLimit() {
  const log = process.env.STACK_AUDIT_SERVICE_LOG;
  if (!log) return;
  try {
    if (/"status":429\b/.test(readFileSync(log, 'utf8'))) {
      throw new Error('ShipFoundry returned HTTP 429. Stop service requests.');
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export function recordServiceRequest(entry) {
  const log = process.env.STACK_AUDIT_SERVICE_LOG;
  if (log) appendFileSync(log, JSON.stringify(entry) + '\n');
}

function hasReleaseText({firstLine}) {
  if (typeof firstLine !== 'string') return false;
  const title = firstLine.trim().replace(/^#{1,6}\s+/, '')
    .replace(/^[a-f0-9]{7,40}(?:[:\s]+|$)/i, '')
    .replace(/^(?:release|version)\s+/i, '');
  return Boolean(title && !versionPattern.test(title.replace(/^v/i, '')));
}

export function summarizeReleaseCoverage(core, ranges) {
  const byPair = new Map(ranges.map((entry) => [entry.name + '@' + entry.installedVersion, entry]));
  return core.map(({name, version}) => {
    const entry = byPair.get(name + '@' + version);
    const status = entry?.entryIndex?.some(hasReleaseText) ? 'available' :
      entry?.discoveryOutcome === 'no_crossing' ? 'up_to_date' : 'unavailable';
    const interrupted = entry?.discoveryOutcome === 'rate_limited' ||
      entry?.discoveryOutcome === 'upstream_unavailable';
    const pending = entry?.pending === true;
    return {name, version, status, pending, partial: status === 'available' &&
      (pending || entry.coverageComplete !== true ||
        Number.isInteger(entry.nextEntryCursor) || interrupted)};
  });
}

export async function releaseData(input, {base = SERVICE_BASE, fetcher = fetch, pause = wait,
  fullText, compact = false, attempts = compact ? 2 : 3, entryId, offline = false} = {}) {
  if (offline) return {mode:'offline', requests:[], ranges:[], state:'unavailable'};
  const plan = approvedPlan(input);
  const origin = serviceOrigin(base);
  if (input.origin && serviceOrigin(input.origin) !== origin) {
    throw new Error('The service origin differs from the reviewed plan.');
  }
  const requests = [];
  async function request(path, body) {
    checkServiceLimit();
    let response;
    try {
      response = await fetcher(origin + path, {
        method: 'POST', credentials: 'omit', redirect: 'error',
        headers: {'content-type':'application/json'},
        body: JSON.stringify(body), signal: AbortSignal.timeout(35_000)
      });
    } catch {
      const receipt = {path, status:'unreachable'};
      requests.push(receipt);
      recordServiceRequest(receipt);
      return null;
    }
    const receipt = {path, status:response.status};
    requests.push(receipt);
    recordServiceRequest(receipt);
    if (response.status === 429) throw new Error('ShipFoundry returned HTTP 429. Stop service requests.');
    if (!response.ok) return null;
    return response.json().catch(() => null);
  }
  if (fullText) {
    if (entryId !== undefined && !/^[a-f0-9]{24}$/.test(entryId)) {
      throw new Error('Use an entry ID issued by the release index.');
    }
    if (fullText.cursor !== undefined &&
        (!Number.isInteger(fullText.cursor) || fullText.cursor < 0 || fullText.cursor > 100_000)) {
      throw new Error('Use the cursor issued by the release index.');
    }
    const [target] = packagesOnly([fullText.package]);
    if (capital.test(target.name)) {
      throw new Error(`The service cannot fetch release notes for mixed-case package ${target.name}.`);
    }
    if (!plan.packages.some(({name, version}) => name === target.name && version === target.version)) {
      throw new Error('Full text can only use a reviewed package pair.');
    }
    const range = await request('/api/release-range', {packages:[target],
      ...(entryId ? {compact: true, entryId} : {fullText: true, cursor: fullText.cursor})});
    return {requests, range};
  }
  const ranges = new Map();
  let paginationBudget = 2;
  // Each batch has unique names because the range endpoint rejects duplicates.
  let remaining = plan.core.filter(({name}) => !capital.test(name));
  for (let pass = 0; pass < attempts && remaining.length; pass++) {
    const retry = [];
    while (remaining.length) {
      const batch = [];
      const names = new Set();
      remaining = remaining.filter((entry) => {
        if (batch.length === 10 || names.has(entry.name)) return true;
        batch.push(entry);
        names.add(entry.name);
        return false;
      });
      const range = await request('/api/release-range', {packages:batch, ...(compact ? {compact: true} : {})});
      if (!Array.isArray(range?.packages)) continue;
      for (const entry of range.packages) {
        const pair = batch.find(({name, version}) => name === entry.name && version === entry.installedVersion);
        if (!pair) continue;
        if (compact && Number.isInteger(entry.nextEntryCursor)) {
          let cursor = entry.nextEntryCursor;
          const rows = [...(entry.entryIndex ?? [])];
          while (paginationBudget > 0 && Number.isInteger(cursor) && cursor >= 0 && cursor <= 100_000) {
            paginationBudget--;
            const followup = await request('/api/release-range', {packages:[pair], compact: true, entryCursor:cursor});
            const next = followup?.packages?.[0];
            if (!next || next.nextEntryCursor === cursor) break;
            rows.push(...(next.entryIndex ?? []));
            cursor = next.nextEntryCursor;
          }
          entry.entryIndex = rows;
          entry.nextEntryCursor = cursor;
        }
        ranges.set(pair.name + '@' + pair.version, entry);
        if (!compact && entry.pending) retry.push(pair);
      }
      if (compact) {
        const gaps = summarizeReleaseCoverage(batch, range.packages);
        retry.push(...batch.filter((_, index) => gaps[index].pending || gaps[index].status === 'unavailable'));
      }
    }
    remaining = retry;
    if (remaining.length && pass + 1 < attempts) await pause(compact ? 60_000 : 1500 * (pass + 1));
  }
  if (compact) {
    const results = [...ranges.values()];
    return {requests, ranges: results, coverage: summarizeReleaseCoverage(plan.core, results)};
  }
  const body = {source:'packages', packages:plan.packages.filter(({name}) => !capital.test(name))};
  let check = body.packages.length ? await request('/api/check', body) : null;
  if (!check?.stack) check = null;
  if (check?.pendingPackages?.length && check.coverageRefresh?.path === '/api/check') {
    await pause(3000);
    const refreshed = await request('/api/check', body);
    if (refreshed?.stack) check = refreshed;
  }
  const rangeResults = [...ranges.values()];
  return {requests, check, ranges:rangeResults,
    uncovered: [...new Set([
      ...(check?.untrackedPackages ?? []),
      ...plan.packages.filter(({name}) => capital.test(name)).map(({name}) => name),
      ...rangeResults.filter((entry) => entry.source === 'unavailable' || entry.pending).map((entry) => entry.name)
    ])],
    state: check ? 'complete' : rangeResults.length ? 'partial' : 'unavailable'};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const offline = args.includes('--offline');
  const [command, file, name, version, page] = args.filter((arg) => arg !== '--offline');
  try {
    if (!['plan', 'fetch-approved', 'full-text-approved', 'index-approved', 'entry-approved'].includes(command) || !file) throw new Error('Use plan, index-approved or entry-approved.');
    const input = JSON.parse(readFileSync(file, 'utf8'));
    if (command === 'plan') {
      console.log(JSON.stringify({origin:serviceOrigin(SERVICE_BASE), ...approvedPlan(input)}, null, 2));
    } else {
      const result = await releaseData(input, {
        offline,
        compact: command === 'index-approved',
        entryId: command === 'entry-approved' ? page : undefined,
        fullText: ['full-text-approved', 'entry-approved'].includes(command) ?
          {package:{name, version}, cursor:command === 'full-text-approved' && page !== undefined ? Number(page) : undefined} : undefined
      });
      console.log(JSON.stringify(result));
    }
  } catch (error) {
    console.error(cliFailure(error, 'Release helper failed. Check the approved plan, command and service origin.'));
    process.exitCode = 1;
  }
}
