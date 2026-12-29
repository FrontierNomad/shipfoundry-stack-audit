import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compatibilityCoverage, compatibilityLimit, finalizeCompatibility } from '../skills/stack-audit/scripts/compatibility.mjs';
import { checkReport } from '../skills/stack-audit/scripts/report-check.mjs';

const advisoryUrl = 'https://example.org/security/advisories/example';
const closing = 'This audit ran once on 2026-12-03. [ShipFoundry](https://shipfoundry.ai/check) checks daily and remembers what you decided.';
const emptyAdoption = 'I read the available core release notes and found nothing that qualified.';
const emptyCompatibility = {untraced: [], overLimit: []};
const countLine = compatibilityCoverage(emptyCompatibility);
const report = [
  '# Dependency audit', '2026-12-03', 'Web. Two packages.', '1. Patch the parser.',
  '', '## Fix now', '', 'Keep this section out of public posts.', '',
  '**Patch the parser**', 'The web route uses the affected parser at `app.ts:42`.',
  'Upgrade the parser and check the normal upload.', `[Advisory](${advisoryUrl})`, '',
  '**Restore input capture**', 'The wrapper at `tracing.ts:13` invokes the old adapter.',
  'The installed hook reads the removed field at `package/hook.js:28`.',
  'Replace the adapter. Verify that normal traces contain the allowed attributes.',
  '', '## Worth adopting', '', emptyAdoption,
  '', '## Coverage', '', countLine,
  '', '## From ShipFoundry', '', `> ${closing}`, ''
].join('\n');
const data = {
  coverage:{compatibility: emptyCompatibility,
    dispositions:[{candidateIds:['a'], status:'applies', reason:'app.ts:42 reaches the parser.'}]},
  findings:[
    {id:'patch', title:'Patch the parser', section:'Fix now', securitySensitive:true, advisoryUrl,
      sources:[{url:advisoryUrl}], evidence:[{path:'app.ts', line:42}]},
    {id:'restore', title:'Restore input capture', section:'Fix now', securitySensitive:false,
      evidence:[{path:'tracing.ts', line:13}], dependencyEvidence:[{path:'package/hook.js', line:28}]}
  ]
};
const prepasses = [{candidates:[{id:'a', importHint:{file:'app.ts',line:42}}]}];

test('accepts a compact report with reached advisory and dependency behavior evidence', () => {
  assert.deepEqual(checkReport(report,data,prepasses), []);
});

test('requires inline urgent anchors and a disposition for a directly imported candidate', () => {
  const unfinished = structuredClone(data);
  unfinished.coverage.dispositions[0].status = 'unresolved';
  const shortened = report.replace('app.ts:42','the web application').replace('package/hook.js:28','the hook');
  assert.match(checkReport(shortened,unfinished,prepasses).join('\n'), /direct import hint/);
  assert.match(checkReport(shortened,unfinished,prepasses).join('\n'), /repo file and line/);
  assert.match(checkReport(shortened,unfinished,prepasses).join('\n'), /dependency file and line/);
});

test('rejects a Fix now entry that has no matching finding', () => {
  const extra = report.replace('## Worth adopting', '**Update every deprecated package**\nRun an update.\n\n## Worth adopting');
  assert.match(checkReport(extra, data, prepasses).join('\n'), /has no JSON finding/);
});

test('requires both release and local evidence for each short adoption block', () => {
  const releaseUrl = 'https://example.org/releases/v2.1.0#cleanup';
  const opportunity = {id:'local-cleanup', title:'Remove the duplicate cleanup', tier:'judgment',
    section:'Worth adopting', evidence:[{path:'cleanup.ts', line:25}], sources:[{url:releaseUrl}],
    releaseEntry:{url:releaseUrl, version:'2.1.0', id:'a'.repeat(24)}, adoptionScope:'repo-specific',
    publisherClaim:'The Cleanup maintainers say the close hook now runs on failed requests.'};
  const item = `**${opportunity.title}** ${opportunity.publisherClaim} [Release entry](${releaseUrl})\n` +
    'The app registers a duplicate callback for failures at `cleanup.ts:25`.\n' +
    'Upgrade to 2.1.0 and delete the duplicate callback.\nCheck one successful cleanup.';
  const complete = report.replace('1. Patch the parser.', '1. Patch the parser.\n2. Adopt Remove duplicate cleanup.')
    .replace(emptyAdoption, item);
  const findings = {...data, mode:'service', findings:[...data.findings, opportunity]};
  assert.deepEqual(checkReport(complete, findings, prepasses), []);
  assert.deepEqual(checkReport(complete.replace('2. Adopt Remove duplicate cleanup.', 'Worth adopting: Remove duplicate cleanup.'),
    findings, prepasses), []);
  assert.match(checkReport(complete.replace('cleanup.ts:25', 'cleanup.ts'), findings, prepasses).join('\n'), /repo file and line/);
  assert.match(checkReport(complete.replace(releaseUrl, 'https://example.org'), findings, prepasses).join('\n'), /specific release entry/);
  assert.match(checkReport(complete.replace(opportunity.publisherClaim, 'Better cleanup.'), findings, prepasses).join('\n'), /publisher claim on the first line/);
  assert.match(checkReport(complete, {...findings, findings:[...data.findings, {...opportunity, adoptionScope:'generic'}]}, prepasses).join('\n'), /quantified publisher result/);

  const generic = {...opportunity, id:'compiler', title:'Quicken warm builds', adoptionScope:'generic',
    publisherClaim:'The maintainers measured 25 percent lower build time.', publisherMetric:'25 percent'};
  const genericItem = `**${generic.title}** ${generic.publisherClaim} [Release entry](${releaseUrl})\n` +
    'Measure the existing compiler lane at `cleanup.ts:25`.';
  const both = {...findings, findings:[...findings.findings, generic]};
  assert.deepEqual(checkReport(complete.replace(item, `${item}\n\n${genericItem}`), both, prepasses), []);
  assert.match(checkReport(complete.replace(item, `${genericItem}\n\n${item}`), both, prepasses).join('\n'), /rank last/);
});

test('accounts for applied workspace peers in the findings or traced omissions', () => {
  const result = structuredClone(data);
  result.coverage.dispositions.push({candidateIds:['workspace-peer'], status:'applies',
    reason:'The workspace peer range excludes the consuming app binding.'});
  const passes = [{candidates:[...prepasses[0].candidates,
    {id:'workspace-peer', type:'peer', consumer:'apps/web'}]}];
  assert.match(checkReport(report, result, passes).join('\n'), /Applied workspace peer candidate/);
  result.coverage.compatibility.overLimit.push({id:'peer', candidateIds:['workspace-peer']});
  assert.doesNotMatch(checkReport(report, result, passes).join('\n'), /Applied workspace peer candidate/);
});

test('counts distinct candidate IDs covered by untraced groups and over-cap rows', () => {
  const line = compatibilityCoverage({
    untraced:[{id:'a', candidateIds:['one', 'two']}, {id:'b', candidateIds:['two', 'three']}, {id:'c'}],
    overLimit:[{id:'d', candidateIds:['four', 'four']}, {id:'e', candidateIds:['four', 'five']}]
  });
  assert.equal(line, 'Compatibility: 3 mismatches (3 candidate IDs) with no traced use in this repo and 2 beyond the 30-row cap (2 candidate IDs) were left out.');
});

test('omits untraced compatibility proposals and renders rows up to the cap with one Coverage line', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'compatibility-test-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const excerpt = 'import {run} from "test-tool";';
  writeFileSync(join(root, 'app.ts'), `${excerpt}\n`);
  writeFileSync(join(root, 'pnpm-lock.yaml'), `${excerpt}\n`);
  const draft = structuredClone(data);
  delete draft.coverage.compatibility;
  const proposal = (id, rank, path = 'app.ts', source = excerpt) => ({id,
    section: 'Unsupported combinations', package: id, installedVersion: '2.0.0',
    evidence: [{path, line: 1, claim: 'The app invokes the constrained tool here.'}],
    compatibility: {expected: '^1.0.0', bound: '2.0.0', consequence: 'Outside the supported range', rank,
      owner: {kind: 'import', path, line: 1, excerpt: source}}});
  for (let i = 0; i < compatibilityLimit; i++) draft.findings.push(proposal(`tool-${i}`, 'supported-tool'));
  draft.findings.push(proposal('shipped', 'shipped-path'), proposal('failure', 'shown-failure'),
    proposal('lock-only', 'shown-failure', 'pnpm-lock.yaml'),
    proposal('wrong-line', 'shown-failure', 'app.ts', 'import {nearby} from "test-tool";'));
  const result = finalizeCompatibility(report.replace(`${countLine}\n`, ''), draft, root);
  const kept = result.data.findings.slice(data.findings.length).map(({id}) => id);
  assert.equal(kept.length, compatibilityLimit);
  assert.deepEqual(kept.slice(0, 2), ['failure', 'shipped']);
  assert.deepEqual(result.data.coverage.compatibility.untraced.map(({id}) => id), ['lock-only', 'wrong-line']);
  assert.deepEqual(result.data.coverage.compatibility.overLimit.map(({id}) => id), ['tool-8', 'tool-9']);
  assert.match(result.report, /Compatibility: 2 mismatches \(0 candidate IDs\) with no traced use in this repo and 2 beyond the 30-row cap \(0 candidate IDs\) were left out\./);
  assert.deepEqual(checkReport(result.report, result.data, prepasses), []);
  assert.match(checkReport(result.report.replace('app.ts:1', 'other.ts:1'), result.data, prepasses).join('\n'),
    /Use the finalized compatibility table/);
});
