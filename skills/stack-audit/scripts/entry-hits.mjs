import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { imports } from './inventory.mjs';

const sourceFile = /\.(?:[cm]?[jt]s|[jt]sx|vue|svelte|json|ya?ml|toml)$/;
const excluded = /(?:^|\/)(?:\.[^/]+|node_modules|vendor|dist|build|tests?|__tests__|fixtures?|__fixtures__|e2e|examples?|stack-audit|secrets?)(?:\/|$)|(?:^|\/)(?:env(?:[.-]|$)|[^/]*lock[^/]*)|\.(?:test|spec)\.[^.]+$/i;
const sourceToken = /[A-Za-z_$][\w$]*(?:[.-][\w$]+)*/g;
const callTail = /^\s*\(/;

const packageName = /^(?:@[^/]+\/)?[^/]+/;
const priority = new Map(['security', 'breaking', 'deprecation', 'fix', 'feature', 'other']
  .map((kind, index) => [kind, index]));

function compareHits(left, right) {
  return Number(right.importsPackage) - Number(left.importsPackage) ||
    Number(right.call) - Number(left.call) ||
    right.identifier.length - left.identifier.length;
}

export function shortlistEntries(ranges, readFiles, {perPackage = 5} = {}) {
  const wanted = new Map();
  const entries = new Map();
  for (const {name, installedVersion, entryIndex} of ranges) {
    for (const {id, version, kind, firstLine, identifiers} of entryIndex ?? []) {
      const key = name + '@' + installedVersion + ':' + id;
      entries.set(key, {id, version, kind, firstLine, name, installedVersion, hits: []});
      for (const identifier of identifiers ?? []) {
        if (!wanted.has(identifier)) wanted.set(identifier, new Set());
        wanted.get(identifier).add(key);
      }
    }
  }
  if (!wanted.size) return [];
  for (const [file, text] of readFiles()) {
    const imported = new Set(imports(text).map(({source}) => source.match(packageName)?.[0]));
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      for (const {0: token, index: column} of line.matchAll(sourceToken)) {
        const call = callTail.test(line.slice(column + token.length));
        for (const identifier of new Set([token, ...token.split('.')])) {
          for (const key of wanted.get(identifier) ?? []) {
            const row = entries.get(key);
            const hit = {identifier, file, line: index + 1, importsPackage: imported.has(row.name),
              call: call && (identifier === token || token.endsWith('.' + identifier))};
            const previous = row.hits.findIndex((item) => item.file === file && item.line === hit.line);
            if (previous >= 0) {
              if (compareHits(hit, row.hits[previous]) >= 0) continue;
              row.hits.splice(previous, 1);
            }
            row.hits.push(hit);
            row.hits.sort(compareHits);
            if (row.hits.length > 3) row.hits.pop();
          }
        }
      }
    }
  }

  const ranked = [...entries.values()].filter(({hits}) => hits.length);
  ranked.sort((left, right) =>
    Number(right.hits[0].importsPackage) - Number(left.hits[0].importsPackage) ||
    Number(right.hits[0].call) - Number(left.hits[0].call) ||
    (priority.get(left.kind) ?? priority.size) - (priority.get(right.kind) ?? priority.size) ||
    compareHits(left.hits[0], right.hits[0]));
  const counts = new Map();
  return ranked.filter(({name, installedVersion}) => {
    const key = name + '@' + installedVersion;
    const count = counts.get(key) ?? 0;
    if (count >= perPackage) return false;
    counts.set(key, count + 1);
    return true;
  });
}

function* sourceFiles(root, scope) {
  const files = execFileSync('git', ['-C', root, 'ls-files', '--cached', '-z'],
    {encoding: 'utf8', maxBuffer: 32 * 1024 * 1024}).split('\0');
  for (const file of files) {
    if (!sourceFile.test(file) || excluded.test(file) ||
        !scope.some((dir) => dir === '.' || file.startsWith(dir + '/'))) continue;
    try {
      const path = realpathSync(resolve(root, file));
      if (!relative(root, path).startsWith('..') && statSync(path).size < 1024 * 1024)
        yield [file, readFileSync(path, 'utf8')];
    } catch {}
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [repo, inventory, response, option] = process.argv.slice(2);
    if (option && option !== '--all') throw new Error('Unknown entry search option.');
    const root = realpathSync(repo);
    const {connectedWorkspaces} = JSON.parse(readFileSync(inventory, 'utf8'));
    const {ranges} = JSON.parse(readFileSync(response, 'utf8'));
    const options = option === '--all' ? {perPackage: Infinity} : {};
    console.log(JSON.stringify(shortlistEntries(ranges, () => sourceFiles(root, connectedWorkspaces), options)));
  } catch {
    console.error('Entry search failed. Check the repository, inventory and private index files.');
    process.exitCode = 1;
  }
}
