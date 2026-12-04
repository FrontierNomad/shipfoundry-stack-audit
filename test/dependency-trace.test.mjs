import assert from 'node:assert/strict';
import test from 'node:test';
import { traceDependency } from '../skills/stack-audit/scripts/dependency-trace.mjs';

test('traces the exact instance through shortest importer paths while tolerating cycles', () => {
  const node = (id, name, version, children = []) => ({id, name, version, children});
  const root = (workspace, requestedName, group, instance) => ({workspace, requestedName, group, instance});
  const inventory = {
    instances: [
      node('wrapper@1.0.0', 'wrapper', '1.0.0', ['shared@1.0.0']),
      node('shared@1.0.0', 'shared', '1.0.0', ['dep@2.0.0(alpha@1.0.0)', 'wrapper@1.0.0']),
      node('dep@2.0.0(alpha@1.0.0)', 'dep', '2.0.0'),
      node('dep@2.0.0(alpha@2.0.0)', 'dep', '2.0.0'),
      node('dep@3.0.0', 'dep', '3.0.0')
    ],
    direct: [
      root('apps/web', 'wrapper', 'dependencies', 'wrapper@1.0.0'),
      root('apps/web', 'shared', 'dependencies', 'shared@1.0.0'),
      root('apps/docs', 'dep', 'devDependencies', 'dep@2.0.0(alpha@2.0.0)'),
      root('apps/worker', 'dep', 'dependencies', 'dep@3.0.0')
    ]
  };
  assert.deepEqual(traceDependency(inventory, 'dep', '2.0.0'), [
    {instance: 'dep@2.0.0(alpha@1.0.0)', importers: [
      {workspace: 'apps/web', group: 'dependencies', requestedName: 'wrapper',
        chain: ['wrapper@1.0.0', 'shared@1.0.0', 'dep@2.0.0(alpha@1.0.0)']},
      {workspace: 'apps/web', group: 'dependencies', requestedName: 'shared',
        chain: ['shared@1.0.0', 'dep@2.0.0(alpha@1.0.0)']}
    ]},
    {instance: 'dep@2.0.0(alpha@2.0.0)', importers: [
      {workspace: 'apps/docs', group: 'devDependencies', requestedName: 'dep',
        chain: ['dep@2.0.0(alpha@2.0.0)']}
    ]}
  ]);
  assert.deepEqual(traceDependency(inventory, 'dep', '9.0.0'), []);
});
