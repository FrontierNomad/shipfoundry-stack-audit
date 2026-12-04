import assert from 'node:assert/strict';
import test from 'node:test';
import { shortlistEntries } from '../skills/stack-audit/scripts/entry-hits.mjs';

test('ranks package imports ahead of unrelated matches and keeps an expanded view', () => {
  const entry = (id, kind, identifier) => ({
    id, kind, version: '1.0.1', firstLine: 'A release note', identifiers: [identifier]
  });
  const ranges = [
    {name: '@example/widget', installedVersion: '1.0.0', entryIndex: [
      entry('coincidence', 'fix', 'value'), entry('wrapper', 'feature', 'cacheHandler'),
      entry('direct', 'fix', 'createWidget')
    ]},
    {name: 'settings', installedVersion: '1.0.0', entryIndex: [
      entry('setting', 'breaking', 'retryDelay')
    ]}
  ];
  const files = () => [
    ['a.ts', 'const value = 7; createWidget();'],
    ['b.ts', '// import {thing} from "@example/widget";\nconst cacheHandler = 1;'],
    ['c.ts', 'import {createWidget} from "@example/widget/server";\ncreateWidget();'],
    ['config.yml', 'retryDelay: 100']
  ];
  const compact = shortlistEntries(ranges, files, {perPackage: 1});
  assert.deepEqual(compact.map(({id}) => id), ['direct', 'setting']);
  assert.equal(compact[0].hits[0].file, 'c.ts');
  const expanded = shortlistEntries(ranges, files, {perPackage: Infinity});
  assert.deepEqual(new Set(expanded.map(({id}) => id)),
    new Set(['coincidence', 'wrapper', 'direct', 'setting']));
  assert.equal(expanded.find(({id}) => id === 'wrapper').hits[0].importsPackage, false);
});

test('ranks a call on an importing path ahead of an incidental fix keyword', () => {
  const ranges = [{
    name: 'worker-sdk',
    installedVersion: '1.0.0',
    entryIndex: [
      {id: 'incidental', kind: 'fix', identifiers: ['longSharedMetadataName']},
      {id: 'called', kind: 'other', identifiers: ['waitForChild']},
    ],
  }];
  const files = () => [['worker.ts', [
    'import {worker} from "worker-sdk";',
    'const longSharedMetadataName = getRunName();',
    'const result = await worker.waitForChild(input);',
  ].join('\n')]];
  const [first] = shortlistEntries(ranges, files, {perPackage: 1});
  assert.equal(first.id, 'called');
  assert.deepEqual(first.hits[0], {
    identifier: 'waitForChild', file: 'worker.ts', line: 3, importsPackage: true, call: true
  });
});
