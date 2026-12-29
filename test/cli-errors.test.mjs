import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { cliFailure } from '../skills/stack-audit/scripts/cli-error.mjs';

const script = (name) => fileURLToPath(new URL(`../skills/stack-audit/scripts/${name}`, import.meta.url));
const run = (name, args) => spawnSync(process.execPath, [script(name), ...args], {encoding:'utf8'});
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'stack-audit-cli-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  return dir;
}
function assertSafe(stderr, generic, reason, forbidden) {
  const lines = stderr.trimEnd().split('\n');
  assert.equal(lines.length, 1);
  assert.ok(lines[0].startsWith(generic), lines[0]);
  assert.ok(lines[0].includes(reason), lines[0]);
  for (const value of forbidden) assert.ok(!stderr.includes(value), `Leaked ${value}`);
}

test('release CLI adds its own error reason and hides parse and fs details', (t) => {
  const dir = temp(t);
  const generic = 'Release helper failed. Check the approved plan, command and service origin.';
  const invalid = join(dir, 'invalid.json');
  writeFileSync(invalid, JSON.stringify({packages:[{name:'bad name', version:'1.0.0'}], core:[]}));
  const invalidRun = run('releases.mjs', ['plan', invalid]);
  assert.equal(invalidRun.status, 1);
  assertSafe(invalidRun.stderr, generic, 'bad name@1.0.0', [dir, '    at ']);
  const broken = join(dir, 'broken.json');
  writeFileSync(broken, '{"secret":"do not print",');
  const brokenRun = run('releases.mjs', ['plan', broken]);
  assert.equal(brokenRun.status, 1);
  assertSafe(brokenRun.stderr, generic, 'a JSON input file could not be parsed',
    [dir, 'do not print', 'SyntaxError']);
  const missing = join(dir, 'missing.json');
  const missingRun = run('releases.mjs', ['plan', missing]);
  assert.equal(missingRun.status, 1);
  assertSafe(missingRun.stderr, generic, 'a file could not be read (ENOENT)', [dir, 'ENOENT:']);
});

test('inventory CLI reports its own and fs errors without paths', (t) => {
  const dir = temp(t);
  const generic = 'Inventory failed. Check the repository root and workspace paths.';
  const missingRun = run('inventory.mjs', [join(dir, 'missing')]);
  assert.equal(missingRun.status, 1);
  assertSafe(missingRun.stderr, generic, 'a file could not be read (ENOENT)', [dir]);
  writeFileSync(join(dir, 'package.json'), '{}');
  const scopeRun = run('inventory.mjs', [dir, 'missing-scope']);
  assert.equal(scopeRun.status, 1);
  assertSafe(scopeRun.stderr, generic, 'Scope must name a workspace with package.json.', [dir]);
});

test('prepass CLI reports parse, fs, own and unexpected errors safely', (t) => {
  const dir = temp(t);
  const generic = 'Prepass failed. Verify the mode, inventory, reviewed pairs and destination.';
  const broken = join(dir, 'broken.json');
  writeFileSync(broken, '{"secret":"do not print",');
  const brokenRun = run('prepass.mjs', ['pins', '.', broken]);
  assert.equal(brokenRun.status, 1);
  assertSafe(brokenRun.stderr, generic, 'a JSON input file could not be parsed',
    [dir, 'do not print', 'SyntaxError']);
  const missingRun = run('prepass.mjs', ['pins', '.', join(dir, 'missing.json')]);
  assert.equal(missingRun.status, 1);
  assertSafe(missingRun.stderr, generic, 'a file could not be read (ENOENT)', [dir]);
  const inventory = join(dir, 'inventory.json');
  writeFileSync(inventory, '{}');
  const plan = join(dir, 'plan.json');
  writeFileSync(plan, 'null');
  const typeRun = run('prepass.mjs', ['check', '.', inventory, plan, 'service']);
  assert.equal(typeRun.status, 1);
  assertSafe(typeRun.stderr, generic, 'the input data had an unexpected shape', [dir, 'Cannot read properties']);
  writeFileSync(plan, JSON.stringify({packages:[{name:'react', version:'19.1.0'}], core:[]}));
  const modeRun = run('prepass.mjs', ['check', '.', inventory, plan, 'bogus']);
  assert.equal(modeRun.status, 1);
  assertSafe(modeRun.stderr, generic, 'Use service or fallback mode.', [dir]);
});

test('keeps the HTTP 429 service message unchanged', () => {
  const message = 'ShipFoundry returned HTTP 429. Stop service requests.';
  assert.equal(cliFailure(new Error(message), 'Generic failure.'), message);
  assert.equal(cliFailure(new TypeError('Cannot read secret'), 'Generic failure.'),
    'Generic failure. the input data had an unexpected shape');
});
