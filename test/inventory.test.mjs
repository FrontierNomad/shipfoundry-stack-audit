import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { audit } from '../skills/stack-audit/scripts/inventory.mjs';

function fixture(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'stack-audit-test-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  for (const [name, contents] of Object.entries(files)) {
    const file = join(root, name);
    mkdirSync(dirname(file), {recursive:true});
    writeFileSync(file, typeof contents === 'string' ? contents : JSON.stringify(contents));
  }
  return root;
}

test('ranks a dependency by reverse reach through a workspace export, alias and re-export', (t) => {
  const root = fixture(t, {
    'package.json': {packageManager:'npm@11.0.0'},
    'apps/web/package.json': {name:'web', dependencies:{'@company/shared':'workspace:*', other:'1.0.0'}},
    'apps/web/tsconfig.json': {compilerOptions:{paths:{'@web/*':['./src/*']}}},
    'apps/web/src/a.ts': "import {wrapped} from '@web/surface';\nimport 'other';",
    'apps/web/src/b.ts': "export {wrapped} from '@web/surface';\nimport 'other';",
    'apps/web/src/c.ts': "export {wrapped} from './b';",
    'apps/web/src/surface.ts': "export {wrapped} from '@company/shared/server';",
    'apps/web/src/a.test.ts': "import './a';",
    'packages/shared/package.json': {name:'@company/shared', exports:{'./server':'./src/server.ts'},
      dependencies:{wrapped:'^1.0.0'}},
    'packages/shared/src/server.ts': "export {wrapped} from 'wrapped';",
    'package-lock.json': {lockfileVersion:3, packages:{
      'node_modules/wrapped':{version:'1.2.3', dependencies:{leaf:'^2.0.0'}},
      'node_modules/wrapped/node_modules/leaf':{version:'2.4.0'},
      'node_modules/leaf':{version:'2.7.0'},
      'node_modules/other':{version:'1.0.0'}
    }}
  });
  const result = audit(root, ['apps/web']);
  assert.equal(result.core[0].name, 'wrapped');
  assert.equal(result.core[0].reach, 4);
  assert.equal(result.core[0].directFiles, 0);
  assert.equal(result.core[0].example.file, 'packages/shared/src/server.ts');
  assert.equal(result.core[0].resolutions[0].version, '1.2.3');
  assert.ok(result.inventory.some(({name, version}) => name === 'leaf' && version === '2.4.0'));
  assert.ok(!result.inventory.some(({version}) => version === '2.7.0'));
  assert.ok(result.lockInventory.some(({version}) => version === '2.7.0'));
});

test('follows the pnpm importer, peer-qualified snapshots and npm aliases', (t) => {
  const root = fixture(t, {
    'package.json': {packageManager:'pnpm@10.0.0'},
    'app/package.json': {dependencies:{alias:'npm:actual@^1', actual:'^1', missing:'^7'}},
    'app/index.ts': "import alias from 'alias';",
    'pnpm-lock.yaml': `lockfileVersion: '9.0'
overrides:
  actual@^1>peer: ^2
importers:
  app:
    dependencies:
      alias:
        specifier: npm:actual@^1
        version: actual@1.2.0(peer@2.0.0)
      actual:
        specifier: ^1
        version: 1.2.0(peer@2.0.0)
packages:
  actual@1.2.0:
    resolution: {integrity: ignored}
    deprecated: 'Migrate to another package'
    peerDependencies:
      peer: ^2
  peer@2.0.0: {}
  leaf@3.1.0: {}
  leaf@3.2.0: {}
snapshots:
  actual@1.2.0(peer@2.0.0):
    dependencies:
      leaf: 3.1.0
      peer: 2.0.0
  peer@2.0.0: {}
  leaf@3.1.0: {}
  leaf@3.2.0: {}
`
  });
  const result = audit(root, ['app']);
  assert.deepEqual(result.inventory, [{name:'actual',version:'1.2.0'}, {name:'leaf',version:'3.1.0'}, {name:'peer',version:'2.0.0'}]);
  const instance = result.instances.find(({name}) => name === 'actual');
  assert.deepEqual(instance.overriddenPeers, ['peer']);
  assert.equal(instance.peerBindings.peer.version, '2.0.0');
  assert.equal(instance.deprecated, 'Migrate to another package');
  assert.equal(result.direct.length, 2);
  assert.equal(result.core[0].resolutions[0].requestedName, 'alias');
  assert.deepEqual(result.unresolved, [{workspace:'app',name:'missing'}]);
});

test('matches Yarn Classic grouped selectors and transitive selectors', (t) => {
  const root = fixture(t, {
    'package.json': {packageManager:'yarn@1.22.0', dependencies:{alpha:'^1.1.0'}},
    'index.js': "require('alpha');",
    'yarn.lock': `"alpha@^1.0.0", "alpha@^1.1.0":
  version "1.2.0"
  dependencies:
    leaf "^2.0.0"
leaf@^2.0.0:
  version "2.3.0"
`
  });
  const result = audit(root);
  assert.deepEqual(result.inventory, [{name:'alpha',version:'1.2.0'}, {name:'leaf',version:'2.3.0'}]);
});

test('matches Berry npm selectors and Bun nested package ancestry', (t) => {
  const yarn = fixture(t, {
    'package.json': {packageManager:'yarn@4.0.0', dependencies:{alpha:'^1'}},
    'yarn.lock': `__metadata:
  version: 8
"alpha@npm:^1, alpha@npm:~1":
  version: 1.2.0
  resolution: "alpha@npm:1.2.0"
  dependencies:
    leaf: "npm:^2"
"leaf@npm:^2":
  version: 2.3.0
  resolution: "leaf@npm:2.3.0"
`
  });
  const bun = fixture(t, {
    'package.json': {packageManager:'bun@1.2.0', dependencies:{alpha:'^1'}},
    'bun.lock': `{
      "lockfileVersion": 1,
      "workspaces": {"": {"dependencies":{"alpha":"^1"}}},
      "packages": {
        "alpha": ["alpha@1.2.0", "", {"dependencies":{"@s/leaf":"^2"}}, ""],
        "alpha/@s/leaf": ["@s/leaf@2.3.0", "", {"dependencies":{"sibling":"^3"}}, ""],
        "alpha/sibling": ["sibling@3.1.0", "", {}, ""],
        "@s/leaf": ["@s/leaf@2.5.0", "", {}, ""],
        "sibling": ["sibling@3.5.0", "", {}, ""],
      },
    }`
  });
  assert.deepEqual(audit(yarn).inventory, [{name:'alpha',version:'1.2.0'}, {name:'leaf',version:'2.3.0'}]);
  assert.deepEqual(audit(bun).inventory, [
    {name:'alpha',version:'1.2.0'}, {name:'@s/leaf',version:'2.3.0'}, {name:'sibling',version:'3.1.0'}
  ]);
});

test('checks a linked workspace peer against each importing workspace locally', (t) => {
  const root = fixture(t, {
    'package.json': {packageManager:'npm@11.0.0'},
    'apps/web/package.json': {dependencies:{'@company/shared':'workspace:*', framework:'^2'}},
    'apps/web/index.ts': "import '@company/shared'; import 'framework';",
    'packages/shared/package.json': {name:'@company/shared', version:'1.2.0', peerDependencies:{framework:'^1'}},
    'package-lock.json': {lockfileVersion:3, packages:{'node_modules/framework':{version:'2.1.0'}}}
  });
  const result = audit(root, ['apps/web']);
  assert.deepEqual(result.workspacePeers, [{
    type:'peer', name:'@company/shared', version:'1.2.0', instance:'packages/shared',
    consumer:'apps/web', peer:'framework', constraint:'^1', installed:'2.1.0'
  }]);
  assert.ok(!result.inventory.some(({name}) => name === '@company/shared'));
  assert.deepEqual(result.direct.find(({name}) => name === 'framework').importHint, {file:'apps/web/index.ts',line:1});
});
