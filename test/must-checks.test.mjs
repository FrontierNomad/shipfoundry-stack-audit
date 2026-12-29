import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { npmSatisfies } from '../skills/stack-audit/scripts/semver.mjs';
import { readCompatibility, reviewGroups, runPrepass, scanRuntimePins } from '../skills/stack-audit/scripts/prepass.mjs';

test('evaluates npm ranges including partial and prerelease comparators', () => {
  assert.equal(npmSatisfies('0.2.6', '^0.2.3'), true);
  assert.equal(npmSatisfies('0.3.0', '^0.2.3'), false);
  assert.equal(npmSatisfies('2.4.0', '^1.0.0 || 2.x'), true);
  assert.equal(npmSatisfies('2.7.0', '1.2 - 2'), true);
  assert.equal(npmSatisfies('3.0.0', '1.2 - 2'), false);
  assert.equal(npmSatisfies('3.0.0-rc.2', '^3.0.0-rc.1'), true);
  assert.equal(npmSatisfies('3.1.0-rc.2', '^3.0.0-rc.1'), false);
  assert.equal(npmSatisfies('2.0.0', 'workspace:*'), null);
});

test('uses instance-specific bindings and skips absent optional peers', () => {
  const nodes = [
    {id: 'client@1', name: 'client', version: '1.0.0', peerRanges: {server: '^2', optional: '^3'},
      optionalPeers: ['optional'], peerBindings: {server: {name: 'server', version: '1.0.0'}}}
  ];
  const violations = readCompatibility(nodes, [], new Map());
  assert.equal(violations.length, 1);
  assert.equal(violations[0].installed, '1.0.0');
  assert.equal(violations[0].constraint, '^2');
});

test('identifies CI and Docker pins with line provenance', () => {
  const pins = scanRuntimePins([
    ['.github/workflows/ci.yml', 'steps:\n  node-version: 20.x\n'],
    ['docker/Dockerfile', 'FROM node:18.20.4-alpine AS deps\nFROM node:lts\nFROM node:${NODE_TAG:-20}-alpine\n'],
    ['docker-compose.yml', 'services:\n  database:\n    image: postgres:13.9-alpine\n  overrideable:\n    image: postgres:${POSTGRES_IMAGE_TAG:-14}\n']
  ]);
  assert.deepEqual(pins.map(({name, version, line}) => [name, version, line]), [
    ['node', '20.0.0', 2], ['node', '18.20.4', 1], ['node', '20.0.0', 3],
    ['postgresql', '13.9.0', 3], ['postgresql', '14.0.0', 5]
  ]);
  assert.equal(pins.filter(({defaultOnly}) => defaultOnly).length, 2);
});

test('reports uncached deprecations without fetching every exact manifest in service mode', async () => {
  const known = {name: 'known', version: '1.0.0'};
  const unknown = {name: 'unknown', version: '2.0.0'};
  const transitive = {name: 'transitive', version: '3.0.0'};
  const packages = [known, unknown, transitive];
  const inventory = {inventory: packages,
    direct: [known, unknown].map((pair) => ({...pair, workspace: '.', importHint: {file:'app.ts', line:1}})),
    instances: [
    {...known, manifestKnown: true, optionalPeers: [], peerBindings: {}},
    {...unknown, manifestKnown: false, optionalPeers: [], peerBindings: {}},
    {...transitive, manifestKnown: false, optionalPeers: [], peerBindings: {}}
  ]};
  const base = 'http://127.0.0.1:59241';
  const publicRequests = [];
  const options = {
    base, mode: 'service',
    fetcher: async (_, request) => {
      assert.deepEqual(JSON.parse(request.body), {packages});
      return Response.json({packages: packages.map((pair) => ({
        ...pair, advisory: {state: 'covered_clean', matches: []},
        deprecation: {state: 'not_covered', matches: []}
      }))});
    },
    readJson: async (url) => {
      publicRequests.push(url);
      return url.endsWith('/known/1.0.0') ? {...known, deprecated: 'Use version 2.'} : unknown;
    }
  };
  const plan = {packages, core: [], origin: base};
  const result = await runPrepass('.', inventory, plan, options);
  assert.deepEqual(result.coverage.deprecation, {not_covered: 2, covered_clean: 1});
  assert.deepEqual(publicRequests, ['https://registry.npmjs.org/unknown/2.0.0']);

  publicRequests.length = 0;
  const optedIn = await runPrepass('.', inventory, plan, {...options, registryGaps: true});
  assert.equal(publicRequests.length, 2);
  assert.deepEqual(optedIn.coverage.deprecation, {covered_with_matches: 1, covered_clean: 1, not_covered: 1});
  assert.equal(optedIn.candidates[0].name, 'known');
});

test('qualifies an overridden lockfile peer using the published range and actual binding', () => {
  const instance = {
    id: 'consumer@1.0.0(peer@2.0.0)', name: 'consumer', version: '1.0.0',
    peerRanges: {peer: '^2'}, optionalPeers: ['peer'], overriddenPeers: ['peer'],
    peerBindings: {peer: {name: 'peer', version: '2.0.0'}}
  };
  const [missing] = readCompatibility([instance], [], new Map());
  assert.match(missing.missing, /published peer range/);
  const registry = new Map([['consumer@1.0.0', {peerDependencies: {peer: '^1'}}]]);
  const [mismatch] = readCompatibility([instance], [], registry);
  assert.equal(mismatch.constraint, '^1');
  assert.equal(mismatch.effectiveRange, '^2');
  assert.equal(mismatch.installed, '2.0.0');
  assert.equal(mismatch.overridden, true);
});

test('groups repeated candidate IDs without merging different peer bindings', () => {
  const base = {type: 'peer', name: 'consumer', version: '1.0.0', peer: 'peer', constraint: '^1'};
  const groups = reviewGroups([
    {...base, id: 'a', instance: 'scope-a', installed: '2.0.0'},
    {...base, id: 'b', instance: 'scope-b', installed: '2.0.0'},
    {...base, id: 'c', instance: 'scope-a', installed: '3.0.0'}
  ]);
  assert.deepEqual(groups.map(({candidateIds}) => candidateIds), [['a', 'b'], ['c']]);
});

test('keeps advisory-specific evidence while grouping by installed resolution', () => {
  const base = {type: 'advisory', name: 'consumer', version: '1.0.0'};
  const groups = reviewGroups([
    {...base, id: 'a', evidence: {id: 'GHSA-a', kind: 'vulnerability', nearestFixedVersion: '1.0.1'}},
    {...base, id: 'b', evidence: {id: 'GHSA-b', kind: 'vulnerability', nearestFixedVersion: '1.1.0'}}
  ]);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].candidateIds, ['a', 'b']);
  assert.deepEqual(groups[0].advisories.map(({id, fixed}) => [id, fixed]),
    [['GHSA-a', '1.0.1'], ['GHSA-b', '1.1.0']]);
});

test('offline overrides service mode and queries OSV and npm directly', async () => {
  const pair = {name:'sample',version:'1.2.3'};
  const requests = [];
  const result = await runPrepass('.', {
    inventory:[pair], direct:[{...pair, workspace:'.', importHint:{file:'app.ts', line:1}}]
  }, {packages:[pair],core:[]}, {
    offline:true, mode:'service',
    fetcher:async () => assert.fail('Service fetch in offline mode'),
    readJson:async (url, options) => {
      requests.push(url);
      if (url.includes('querybatch')) {
        assert.deepEqual(options.jsonBody, {queries:[{package:{ecosystem:'npm',name:pair.name},version:pair.version}]});
        return {results:[{}]};
      }
      return pair;
    }
  });
  assert.equal(result.mode, 'fallback');
  assert.deepEqual(requests, [
    'https://api.osv.dev/v1/querybatch', 'https://registry.npmjs.org/sample/1.2.3'
  ]);
  assert.deepEqual(result.coverage.advisory, {covered_clean:1});
});

test('uses local exact manifests and checks a transitive pair with an advisory', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stack-audit-manifest-'));
  t.after(() => rmSync(root, {recursive:true}));
  const local = {name:'local', version:'1.0.0'};
  const matched = {name:'matched', version:'2.0.0'};
  const packages = [local, matched];
  const manifestDir = join(root, 'apps', 'web', 'node_modules', 'local');
  mkdirSync(manifestDir, {recursive:true});
  writeFileSync(join(manifestDir, 'package.json'), JSON.stringify({...local, engines:{node:'>=22'}}));
  const requests = [];
  const result = await runPrepass(root, {
    inventory:packages, direct:[{...local, workspace:'apps/web', importHint:{file:'apps/web/index.ts', line:1}}],
    instances:packages.map((pair) => ({...pair, manifestKnown:false, optionalPeers:[], peerBindings:{}}))
  }, {packages, core:[]}, {
    mode:'service', fetcher:async () => Response.json({packages:[
      {...local, advisory:{state:'covered_clean', matches:[]}},
      {...matched, advisory:{state:'covered_with_matches', matches:[{id:'GHSA-example'}]}}
    ]}),
    readJson:async (url) => {
      requests.push(url);
      return matched;
    }
  });
  assert.deepEqual(requests, ['https://registry.npmjs.org/matched/2.0.0']);
  assert.equal(result.manifestGaps, 0);
});

test('queries public OSV for mixed-case packages in service mode without calling must-checks', async () => {
  const mixed = {name:'JSONStream', version:'1.3.5'};
  const serviceCalls = [];
  const publicCalls = [];
  const result = await runPrepass('.', {inventory:[mixed]}, {packages:[mixed], core:[]}, {
    mode:'service',
    fetcher:async (_url, request) => {
      serviceCalls.push(JSON.parse(request.body));
      return Response.json({packages:[]});
    },
    readJson:async (url, options) => {
      publicCalls.push([url, options?.jsonBody]);
      if (url.endsWith('/querybatch')) return {results:[{}]};
      return null;
    }
  });
  assert.deepEqual(serviceCalls, []);
  assert.deepEqual(publicCalls, [['https://api.osv.dev/v1/querybatch', {queries:[
    {package:{ecosystem:'npm', name:'JSONStream'}, version:'1.3.5'}
  ]}]]);
  assert.deepEqual(result.coverage.advisory, {covered_clean:1});
});

test('sends only service-safe pairs to must-checks while mixed-case pairs use OSV', async () => {
  const mixed = {name:'JSONStream', version:'1.3.5'};
  const react = {name:'react', version:'19.1.0'};
  const serviceBodies = [];
  const publicQueries = [];
  await runPrepass('.', {inventory:[mixed, react]}, {packages:[mixed, react], core:[]}, {
    mode:'service',
    fetcher:async (_url, request) => {
      const {packages} = JSON.parse(request.body);
      serviceBodies.push(packages);
      return Response.json({packages:packages.map((pair) => ({...pair,
        advisory:{state:'covered_clean', matches:[]},
        deprecation:{state:'covered_clean', matches:[]}
      }))});
    },
    readJson:async (url, options) => {
      if (url.endsWith('/querybatch')) {
        publicQueries.push(options.jsonBody.queries);
        return {results:options.jsonBody.queries.map(() => ({}))};
      }
      return null;
    }
  });
  assert.deepEqual(serviceBodies, [[react]]);
  assert.deepEqual(publicQueries, [[
    {package:{ecosystem:'npm', name:'JSONStream'}, version:'1.3.5'}
  ]]);
});

test('stops must-check processing on a service 429', async () => {
  const pair = {name:'sample', version:'1.0.0'};
  await assert.rejects(runPrepass('.', {inventory:[pair]}, {packages:[pair], core:[]}, {
    mode:'service', fetcher:async () => new Response(null, {status:429}),
    readJson:async () => assert.fail('Public lookups should not hide the limit')
  }), /HTTP 429/);
});

test('keeps mirror matches when the public lookup repairs incomplete coverage', async () => {
  const pair = {name:'sample',version:'1.2.3'};
  const advisory = {id:'GHSA-test-incomplete-match'};
  const result = await runPrepass('.', {inventory:[pair]}, {packages:[pair],core:[]}, {
    mode:'service', fetcher:async () => Response.json({packages:[{...pair,
      advisory:{state:'covered_with_matches',complete:false,matches:[advisory]}
    }]}), readJson:async () => ({results:[{}]})
  });
  assert.deepEqual(result.coverage.advisory, {covered_with_matches:1});
  assert.deepEqual(result.candidates[0].evidence, advisory);
});

test('checks configured runtime support without widening the service plan', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'stack-audit-runtime-'));
  t.after(() => rmSync(root, {recursive:true}));
  writeFileSync(join(root, 'compose.yml'), 'services:\n  db:\n    image: postgres:${POSTGRES_MAJOR:-14}\n');
  writeFileSync(join(root, 'Dockerfile'), 'FROM node:18-alpine\n');
  const packagePair = {name:'sample', version:'1.0.0'};
  const result = await runPrepass(root, {
    inventory:[packagePair], runtimeFiles:['compose.yml', 'Dockerfile']
  }, {packages:[packagePair], core:[]}, {
    mode:'service',
    fetcher:async (_, request) => {
      assert.deepEqual(JSON.parse(request.body), {packages:[packagePair]});
      return Response.json({packages:[{...packagePair, advisory:{state:'covered_clean', matches:[]}}]});
    },
    readJson:async (url) => {
      assert.equal(url, 'https://raw.githubusercontent.com/nodejs/Release/main/schedule.json');
      return {v18:{start:'2022-04-19', end:'2025-04-30'}};
    }
  });
  const candidates = result.candidates.filter(({type}) => type === 'support');
  assert.equal(candidates.length, 2);
  assert.deepEqual(candidates.find(({name}) => name === 'postgresql').pins, [{
    name:'postgresql', version:'14.0.0', file:'compose.yml', line:3, exact:false, defaultOnly:true
  }]);
  assert.deepEqual(candidates.find(({name}) => name === 'node').pins, [{
    name:'node', version:'18.0.0', file:'Dockerfile', line:1, exact:false
  }]);
});
