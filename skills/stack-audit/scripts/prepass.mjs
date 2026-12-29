import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { cliFailure } from './cli-error.mjs';
import { fetchPrimary } from './primary.mjs';
import { approvedPlan, SERVICE_BASE, serviceOrigin, checkServiceLimit, recordServiceRequest } from './releases.mjs';
import { npmSatisfies } from './semver.mjs';

const idPattern = /^[A-Za-z0-9-]{3,120}$/;
const keyOf = ({name, version}) => name + '@' + version;
const gap = {state: 'not_covered', matches: []};
const nodeScheduleUrl = 'https://raw.githubusercontent.com/nodejs/Release/main/schedule.json';
const nextPolicyUrl = 'https://nextjs.org/support-policy';
const josePolicyUrl = 'https://github.com/panva/jose/discussions/790';
const postgresPolicyUrl = 'https://www.postgresql.org/support/versioning/';
const mirrorUrl = '/api/must-checks';

export function scanRuntimePins(files) {
  const pins = [];
  for (const [file, content] of files) {
    for (const [index, line] of content.split(/\r?\n/).entries()) {
      const matches = [...line.matchAll(
        /(?:\bFROM\s+(?:--\S+\s+)*(?:[\w.-]+\/)*node:(?:\$\{[\w]+:-)?|\bimage:\s*["']?(?:[\w.-]+\/)*node:(?:\$\{[\w]+:-)?|\bnode-version:\s*["']?|^\s*node(?:js)?\s+[="' ]*|^\s*['"]?)(v?\d+(?:\.\d+){0,2})(?=[\s.'",#@}-]|$)/gi
      )];
      for (const match of matches) {
        if (!match[0].match(/[A-Za-z]/) && !/(?:\.nvmrc|\.node-version)$/.test(file)) continue;
        const parts = match[1].replace(/^v/i, '').split('.');
        const version = [...parts, '0', '0'].slice(0, 3).join('.');
        pins.push({name: 'node', version, file, line: index + 1, exact: parts.length === 3,
          ...(match[0].includes('${') ? {defaultOnly:true} : {})});
      }
      const postgres = line.match(/(?:\bFROM\s+(?:--\S+\s+)*|\bimage:\s*["']?)(?:[\w.:-]+\/)*postgres:(?:\$\{[\w]+:-)?(\d+(?:\.\d+){0,2})(?=[\s.'",#@}-]|$)/i);
      if (postgres) {
        const parts = postgres[1].split('.');
        pins.push({name: 'postgresql', version: [...parts, '0', '0'].slice(0, 3).join('.'),
          file, line: index + 1, exact: parts.length === 3,
          ...(postgres[0].includes('${') ? {defaultOnly:true} : {})});
      }
      if (/node-version:\s*\[/.test(line)) {
        for (const match of line.slice(line.indexOf('[')).matchAll(/\b(v?\d+(?:\.\d+){0,2})(?=[.'",\s\]])/gi)) {
          const parts = match[1].replace(/^v/i, '').split('.');
          pins.push({name: 'node', version: [...parts, '0', '0'].slice(0, 3).join('.'),
            file, line: index + 1, exact: parts.length === 3});
        }
      }
    }
  }
  return pins;
}

export function readCompatibility(instances, pins, manifests) {
  const result = [];
  for (const instance of instances) {
    const manifest = manifests.get(keyOf(instance));
    const peers = {...manifest?.peerDependencies, ...instance.peerRanges};
    const optional = new Set([
      ...instance.optionalPeers,
      ...Object.keys(manifest?.peerDependenciesMeta ?? {}).filter((name) => manifest.peerDependenciesMeta[name]?.optional === true)
    ]);
    for (const [name, effectiveRange] of Object.entries(peers)) {
      const bound = instance.peerBindings[name];
      const overridden = instance.overriddenPeers?.includes(name) === true;
      const publishedRange = manifest?.peerDependencies?.[name];
      const constraint = overridden && typeof publishedRange === 'string' ? publishedRange : effectiveRange;
      if (!bound && optional.has(name)) continue;
      if (overridden && !manifest) {
        result.push({type: 'peer', name: instance.name, version: instance.version, instance: instance.id,
          peer: name, installed: bound?.version ?? null, constraint, overridden,
          missing: 'Cannot verify the published peer range obscured by the lockfile override.'});
        continue;
      }
      const satisfied = bound ? npmSatisfies(bound.version, constraint) : null;
      if (satisfied === true) continue;
      result.push({type: 'peer', name: instance.name, version: instance.version, instance: instance.id,
        peer: name, installed: bound?.version ?? null, constraint,
        ...(overridden ? {overridden, effectiveRange} : {}),
        ...(satisfied === null ? {missing: bound ? 'Unsupported peer range syntax.' : 'This lock instance has no verified peer binding.'} : {})});
    }
    const constraint = instance.engines?.node ?? manifest?.engines?.node;
    if (!constraint) continue;
    for (const pin of pins) {
      if (pin.name !== 'node' || !pin.exact) continue;
      const satisfied = npmSatisfies(pin.version, constraint);
      if (satisfied === false) result.push({type: 'engine', name: instance.name, version: instance.version,
        instance: instance.id, installed: pin.version, constraint, pin});
    }
  }
  return result;
}

function recordPublic(origin) {
  if (process.env.STACK_AUDIT_FETCH_LOG) appendFileSync(process.env.STACK_AUDIT_FETCH_LOG, origin + '\n');
}

function primaryJson(url, options, record) {
  return fetchPrimary(url, {record, maxBytes: 4 * 1024 * 1024, ...options})
    .then((body) => JSON.parse(body.toString('utf8')));
}

async function concurrently(items, limit, run) {
  const iterator = items.entries(), results = [];
  await Promise.all(Array.from({length: Math.min(limit, items.length)}, async () => {
    for (const [index, item] of iterator) results[index] = await run(item);
  }));
  return results;
}

async function serviceLookup(plan, base, fetcher) {
  const origin = serviceOrigin(base);
  if (plan.origin && serviceOrigin(plan.origin) !== origin) throw new Error('The service origin differs from the reviewed plan.');
  const packages = plan.packages.filter(({name}) => !/[A-Z]/.test(name));
  if (!packages.length) return new Map();
  checkServiceLimit();
  let response;
  try {
    response = await fetcher(origin + mirrorUrl, {
      method: 'POST', headers: {'content-type': 'application/json'},
      body: JSON.stringify({packages}), credentials: 'omit', redirect: 'error',
      signal: AbortSignal.timeout(30_000)
    });
  } catch {
    recordServiceRequest({path: mirrorUrl, status: 'unreachable'});
    return new Map();
  }
  recordServiceRequest({path: mirrorUrl, status: response.status});
  if (response.status === 429) throw new Error('ShipFoundry returned HTTP 429. Stop service requests.');
  if (!response.ok) return new Map();
  const body = await response.json().catch(() => null);
  return new Map((Array.isArray(body?.packages) ? body.packages : []).map((entry) => [keyOf(entry), entry]));
}

function normalizeOsvDetail(row, pair) {
  if (!row || row.withdrawn) return null;
  const affected = (row.affected ?? []).filter((part) => part.package?.ecosystem === 'npm' &&
    part.package?.name === pair.name);
  const fixed = [...new Set(affected.flatMap((part) => (part.ranges ?? []).flatMap((range) =>
    range.events.flatMap(({fixed}) => typeof fixed === 'string' ? [fixed] : []))))];
  return {
    id: row.id, kind: row.id.startsWith('MAL-') ? 'malware' : 'vulnerability',
    aliases: (row.aliases ?? []).filter((id) => idPattern.test(id)),
    review: row.database_specific?.github_reviewed === true ? 'reviewed' :
      row.database_specific?.github_reviewed === false ? 'unreviewed' : 'unspecified',
    severity: row.database_specific?.severity?.toLowerCase() ?? 'unknown',
    summary: row.id.startsWith('MAL-') ? 'OSV reports malware in this npm package.' :
      row.summary?.trim().split(/\r?\n/, 1)[0]?.slice(0, 320),
    fixedRanges: fixed.map((version) => '>=' + version),
    affected: affected.map(({ranges, versions}) => ({ranges, versions})),
    url: 'https://osv.dev/vulnerability/' + row.id
  };
}

async function publicAdvisories(pairs, readJson) {
  const rows = new Map();
  const batches = [];
  for (let index = 0; index < pairs.length; index += 500) batches.push(pairs.slice(index, index + 500));
  await concurrently(batches, 4, async (batch) => {
    let pending = batch.map((pair) => ({pair, ids: new Set(), token: undefined}));
    for (let page = 0; pending.length && page < 10; page++) {
      const queries = pending.map(({pair, token}) => ({package: {ecosystem: 'npm', name: pair.name},
        version: pair.version, ...(token ? {page_token: token} : {})}));
      const body = await readJson('https://api.osv.dev/v1/querybatch', {jsonBody: {queries}})
        .catch(() => null);
      if (body?.results?.length !== pending.length) break;
      pending = pending.filter((item, index) => {
        const result = body.results[index];
        for (const {id} of result.vulns ?? []) if (idPattern.test(id)) item.ids.add(id);
        item.token = result.next_page_token;
        if (!item.token) rows.set(keyOf(item.pair), [...item.ids]);
        return Boolean(item.token);
      });
    }
  });
  const ids = [...new Set([...rows.values()].flat())];
  const details = new Map(await concurrently(ids, 12, async (id) =>
    [id, await readJson('https://api.osv.dev/v1/vulns/' + id).catch(() => null)]));
  return new Map(pairs.flatMap((pair) => {
    const matches = rows.get(keyOf(pair));
    if (!matches) return [];
    const complete = matches.every((id) => details.get(id)?.id === id);
    return [[keyOf(pair), {
      state: complete ? (matches.length ? 'covered_with_matches' : 'covered_clean') : 'not_covered',
      matches: matches.map((id) => normalizeOsvDetail(details.get(id), pair) ??
        (!details.get(id) ? {id, url: 'https://osv.dev/vulnerability/' + id, missing: 'Read the public advisory record.'} : null))
        .filter(Boolean)
    }]];
  }));
}

async function getManifests(pairs, readJson) {
  return new Map(await concurrently(pairs, 18, async (pair) => {
    const url = 'https://registry.npmjs.org/' + encodeURIComponent(pair.name) + '/' + encodeURIComponent(pair.version);
    const manifest = await readJson(url).catch(() => null);
    return [keyOf(pair), manifest?.version === pair.version && manifest?.name === pair.name ? manifest : null];
  }));
}

function installedManifest(root, pair, imports) {
  for (const {workspace, requestedName} of [...imports, {workspace: '.', requestedName: pair.name}]) {
    let dir = resolve(root, workspace ?? '.');
    while (!relative(root, dir).startsWith('..')) {
      try {
        const path = realpathSync(join(dir, 'node_modules', requestedName ?? pair.name, 'package.json'));
        if (!relative(root, path).startsWith('..') && statSync(path).size <= 4 * 1024 * 1024) {
          const manifest = JSON.parse(readFileSync(path, 'utf8'));
          if (manifest.name === pair.name && manifest.version === pair.version) return manifest;
        }
      } catch {
        // The pinned dependency can be absent from a source-only checkout.
      }
      if (dir === root) break;
      dir = dirname(dir);
    }
  }
}

async function publicSupport(pairs, readJson) {
  const entries = new Map();
  const requestNode = pairs.some(({name}) => name === 'node');
  const schedule = requestNode ? await readJson(nodeScheduleUrl).catch(() => null) : null;
  const today = new Date().toISOString().slice(0, 10);
  const next = {12:'2023-10-26',13:'2024-10-26',14:'2025-10-26',15:'2027-01-31',16:'2027-10-21'};
  const postgres = {10:'2022-11-10',11:'2023-11-09',12:'2024-11-21',13:'2025-11-13',
    14:'2026-11-12',15:'2027-11-11',16:'2028-11-09',17:'2029-11-08',18:'2030-11-14',19:'2031-11-19'};
  for (const pair of pairs) {
    const major = pair.version.split('.')[0];
    const line = schedule?.['v' + major];
    const endDate = pair.name === 'node' && line?.start <= today ? line?.end :
      pair.name === 'next' ? next[major] :
      pair.name === 'jose' && ['2','4','5'].includes(major) ? '2026-04-30' :
      pair.name === 'postgresql' ? postgres[major] : null;
    if (!endDate) continue;
    const url = pair.name === 'node' ? nodeScheduleUrl : pair.name === 'next' ? nextPolicyUrl :
      pair.name === 'postgresql' ? postgresPolicyUrl : josePolicyUrl;
    const matches = endDate < today ? [{kind: 'end_of_support', endDate, url}] : [];
    entries.set(keyOf(pair), {state: matches.length ? 'covered_with_matches' : 'covered_clean', matches});
  }
  return entries;
}

function extractRuntimeFiles(root, files) {
  return files.flatMap((file) => {
    try {
      const real = realpathSync(join(root, file));
      if (relative(root, real).startsWith('..') || statSync(real).size > 1024 * 1024) return [];
      return [[file, readFileSync(real, 'utf8')]];
    } catch { return []; }
  });
}

function summarizeCoverage(check, counts) {
  counts[check.state] = (counts[check.state] ?? 0) + 1;
}

const severityRank = {critical: 4, high: 3, moderate: 2, medium: 2, low: 1};

export function reviewGroups(candidates) {
  const groups = new Map();
  for (const candidate of candidates) {
    const {id, type, name, version, peer, constraint, installed, missing, evidence} = candidate;
    const key = JSON.stringify([type, name, version, peer, constraint, installed, missing,
      evidence?.kind, evidence?.endDate, candidate.consumer]);
    if (!groups.has(key)) {
      groups.set(key, {type, name, version, peer, constraint, installed, missing,
        supportEnd: evidence?.endDate, source: type === 'advisory' ? undefined : evidence?.url,
        consumer:candidate.consumer, candidateIds: []});
    }
    const group = groups.get(key);
    group.candidateIds.push(id);
    if (candidate.importHint) group.importHint ??= candidate.importHint;
    if (type === 'advisory') {
      group.advisories ??= [];
      group.advisories.push({candidateId:id, id:evidence.id, severity:evidence.severity,
        fixed:evidence.nearestFixedVersion});
    }
  }
  const severity = (group) => Math.max(0, ...(group.advisories ?? [])
    .map(({severity}) => severityRank[severity?.toLowerCase()] ?? 0));
  return [...groups.values()].sort((a, b) =>
    Number(Boolean(b.importHint)) - Number(Boolean(a.importHint)) ||
    severity(b) - severity(a) || Number(b.type === 'advisory') - Number(a.type === 'advisory'));
}

export async function runPrepass(root, inventory, rawPlan, options = {}) {
  const plan = {...approvedPlan(rawPlan), origin: rawPlan.origin};
  const mode = options.offline ? 'fallback' : options.mode;
  const {base = SERVICE_BASE, fetcher = fetch,
    registryGaps = mode === 'fallback'} = options;
  const publicFetches = new Map();
  const readJson = options.readJson ?? ((url, settings) => primaryJson(url, {
    ...settings, offline:options.offline, serviceBase:base
  }, (origin) => {
    publicFetches.set(origin, (publicFetches.get(origin) ?? 0) + 1);
    recordPublic(origin);
  }));
  if (!['service', 'fallback'].includes(mode)) throw new Error('Use service or fallback mode.');
  root = realpathSync(root);
  const pins = scanRuntimePins(extractRuntimeFiles(root, inventory.runtimeFiles ?? []));
  const remote = mode === 'service' ? await serviceLookup(plan, base, fetcher) : new Map();
  const runtimePairs = pins.map(({name, version}) => ({name, version}));
  const runtimeKeys = new Set(runtimePairs.map(keyOf));
  const reviewPairs = [...new Map([...plan.packages, ...runtimePairs].map((pair) => [keyOf(pair), pair])).values()];
  const scopedKeys = new Set(inventory.inventory.map(keyOf));
  const pairs = plan.packages.filter((pair) => !runtimeKeys.has(keyOf(pair)) || scopedKeys.has(keyOf(pair)));
  const packageKeys = new Set(pairs.map(keyOf));
  const instances = inventory.instances ?? [];
  const reviewed = new Set(plan.packages.map(keyOf));
  const scopedInstances = instances.filter((instance) => reviewed.has(keyOf(instance)));
  const manifestGaps = new Set(scopedInstances.filter(({manifestKnown, overriddenPeers}) =>
    !manifestKnown || overriddenPeers?.length).map(keyOf));
  const deprecatedAtLock = new Map(instances.filter(({deprecated}) => deprecated)
    .map((instance) => [keyOf(instance), instance.deprecated]));
  const [advisories, support] = await Promise.all([
    publicAdvisories(pairs.filter((pair) => !remote.has(keyOf(pair)) ||
      !remote.get(keyOf(pair)).advisory || remote.get(keyOf(pair)).advisory.state === 'not_covered' ||
      remote.get(keyOf(pair)).advisory?.complete === false), readJson),
    publicSupport(reviewPairs.filter((pair) => !remote.get(keyOf(pair))?.support ||
      remote.get(keyOf(pair)).support.state === 'not_covered'), readJson)
  ]);
  const directImports = new Map();
  for (const entry of inventory.direct ?? []) {
    if (!entry.importHint) continue;
    const key = keyOf(entry);
    const matches = directImports.get(key) ?? [];
    matches.push(entry);
    directImports.set(key, matches);
  }
  const manifests = new Map();
  const registryPairs = [];
  for (const pair of pairs) {
    const key = keyOf(pair);
    const row = remote.get(key);
    const matched = row?.advisory?.matches?.length || advisories.get(key)?.matches?.length ||
      row?.deprecation?.matches?.length || deprecatedAtLock.has(key);
    if (!directImports.has(key) && !matched) continue;
    const local = installedManifest(root, pair, directImports.get(key) ?? []);
    if (local) {
      manifests.set(key, local);
      continue;
    }
    const deprecationGap = !row?.deprecation || row.deprecation.state === 'not_covered';
    if (manifestGaps.has(key) || (deprecationGap && (registryGaps || deprecatedAtLock.has(key)))) {
      registryPairs.push(pair);
    }
  }
  for (const [key, manifest] of await getManifests(registryPairs, readJson)) manifests.set(key, manifest);

  const counts = {advisory: {}, deprecation: {}, support: {}};
  const candidates = [];
  for (const pair of reviewPairs) {
    const key = keyOf(pair), row = remote.get(key), detail = manifests.get(key);
    const runtimeOnly = runtimeKeys.has(key) && !packageKeys.has(key);
    const publicAdvisory = advisories.get(key);
    const mirrored = row?.advisory;
    const matched = new Map((mirrored?.matches ?? []).map((match) => [match.id, match]));
    for (const match of publicAdvisory?.matches ?? []) {
      if (!matched.has(match.id) || matched.get(match.id).missing) matched.set(match.id, match);
    }
    const deprecated = detail?.deprecated || deprecatedAtLock.get(key);
    const covered = [publicAdvisory, mirrored].some((check) =>
      check && check.state !== 'not_covered' && check.complete !== false);
    const checks = {
      advisory: runtimeOnly ? gap : {
        state: covered ? (matched.size ? 'covered_with_matches' : 'covered_clean') : 'not_covered',
        matches: [...matched.values()]
      },
      deprecation: runtimeOnly ? gap : row?.deprecation?.state && row.deprecation.state !== 'not_covered'
        ? row.deprecation : detail || deprecated ? {
          state: deprecated ? 'covered_with_matches' : 'covered_clean',
          matches: deprecated ? [{kind: 'registry_deprecation', message: String(deprecated).slice(0, 240),
            url: 'https://www.npmjs.com/package/' + pair.name + '/v/' + pair.version}] : []
        } : gap,
      support: support.get(key) ?? row?.support ?? gap
    };
    for (const [type, check] of Object.entries(checks)) {
      summarizeCoverage(check, counts[type]);
      for (const evidence of check.matches) candidates.push({type, ...pair, evidence,
        ...(runtimeKeys.has(key) ? {pins: pins.filter((pin) => keyOf(pin) === key)} : {})});
    }
  }
  const compatibility = readCompatibility(scopedInstances, pins, manifests);
  const importsByPair = new Map(), importsByInstance = new Map();
  for (const row of inventory.direct ?? []) {
    if (!row.importHint) continue;
    importsByPair.set(keyOf(row), row.importHint);
    importsByInstance.set(row.instance, row.importHint);
  }
  const candidateIds = new Map();
  for (const candidate of [...candidates, ...compatibility, ...(inventory.workspacePeers ?? [])]) {
    const id = createHash('sha256').update(JSON.stringify(candidate)).digest('hex').slice(0, 20);
    const importHint = candidate.instance ? importsByInstance.get(candidate.instance) :
      importsByPair.get(keyOf(candidate));
    candidateIds.set(id, {id, ...candidate, ...(importHint ? {importHint} : {})});
  }
  return {
    mode, advisorySource: mode === 'service' && remote.size ? 'ShipFoundry mirror and OSV for uncovered pairs' : 'OSV',
    checkedPairs: plan.packages.length,
    publicFetches: Object.fromEntries(publicFetches),
    runtimePins: pins, coverage: counts,
    manifestGaps: [...manifestGaps].filter((key) => !manifests.get(key)).length,
    reviewGroups: reviewGroups(candidateIds.values()),
    candidates: [...candidateIds.values()]
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const offline = args.includes('--offline');
  const [command, root, inventoryFile, planFile, mode, option] = args.filter((arg) => arg !== '--offline');
  try {
    const inventory = JSON.parse(readFileSync(inventoryFile, 'utf8'));
    if (command === 'pins') {
      console.log(JSON.stringify(scanRuntimePins(extractRuntimeFiles(realpathSync(root), inventory.runtimeFiles ?? []))));
    } else if (command === 'check') {
      if (option && option !== '--registry-gaps') throw new Error('Unknown prepass option.');
      const plan = JSON.parse(readFileSync(planFile, 'utf8'));
      console.log(JSON.stringify(await runPrepass(root, inventory, plan, {
        mode, offline, registryGaps: offline || mode === 'fallback' || option === '--registry-gaps'
      })));
    } else throw new Error('Use pins or check.');
  } catch (error) {
    console.error(cliFailure(error, 'Prepass failed. Verify the mode, inventory, reviewed pairs and destination.'));
    process.exitCode = 1;
  }
}
