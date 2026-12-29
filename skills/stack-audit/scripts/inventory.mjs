import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { cliFailure } from './cli-error.mjs';
import { npmSatisfies } from './semver.mjs';

const exact = /^(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)(?=$|\(|_)/;
const npmName = /^(?:@[\w.-]+\/)?[\w.-]+/;
const sourceExtension = /\.(?:[cm]?[jt]s|[jt]sx|vue|svelte)$/;
const ignored = /(^|\/)(?:\.[^/]+|node_modules|vendor|dist|build|coverage|generated|__tests__|__fixtures__|fixtures|tests?|examples?|demos?|benchmarks?|stack-audit|secrets?)(\/|$)|\.(?:test|spec|stories|d)\.[^.]+$/;
const groups = ['dependencies', 'optionalDependencies', 'devDependencies', 'peerDependencies'];

function jsonc(text) {
  return JSON.parse(text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (value) => value.startsWith('"') ? value : '').replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g,
    (value) => value === ',' ? '' : value));
}

const unquote = (value) => value.trim().replace(/^(['"])(.*)\1$/, '$2');
const versionOf = (value) => typeof value === 'string' ? value.match(exact)?.[1] : undefined;
function manifestDeps(manifest) {
  return Object.assign({}, ...groups.map((group) => manifest[group]));
}
function pair(reference, defaultName) {
  const value = unquote(reference).replace(/^(?:\/|npm:)/, '');
  const bareVersion = versionOf(value);
  if (bareVersion) return { name: defaultName, version: bareVersion };
  const match = value.match(/^(@[^/@]+\/[^/@]+|[^/@]+)[@/](.+)$/);
  const version = versionOf(match?.[2] ?? value);
  return version ? { name: match?.[1] ?? defaultName, version } : undefined;
}

function npmLock(data) {
  const packages = data.packages ?? {};
  if (!data.packages) {
    function flatten(dependencies, parent) {
      for (const [name, entry] of Object.entries(dependencies ?? {})) {
        const path = posix.join(parent, 'node_modules', name);
        packages[path] = entry;
        flatten(entry.dependencies, path);
      }
    }
    flatten(data.dependencies, '');
  }
  function at(path, name) {
    for (let dir = path; ; dir = posix.dirname(dir)) {
      const candidate = posix.join(dir === '.' ? '' : dir, 'node_modules', name);
      if (packages[candidate]) return candidate;
      if (dir === '' || dir === '.') return;
    }
  }
  return {
    direct: (dir, name) => at(dir, name),
    nodes: new Map(Object.entries(packages).flatMap(([path, entry]) => {
      const name = entry.name ?? path.split('node_modules/').at(-1);
      if (!path.includes('node_modules/') || !versionOf(entry.version)) return [];
      const refs = data.packages ? {...entry.dependencies, ...entry.optionalDependencies, ...entry.peerDependencies} : entry.requires;
      return [[path, {
        name, version: entry.version, children: Object.keys(refs ?? {}).map((dependency) => at(path, dependency)),
        peerRanges: entry.peerDependencies ?? {},
        optionalPeers: Object.keys(entry.peerDependenciesMeta ?? {}).filter((peer) => entry.peerDependenciesMeta[peer]?.optional),
        peerIds: Object.fromEntries(Object.keys(entry.peerDependencies ?? {}).map((peer) => [peer, at(path, peer)])),
        engines: entry.engines ?? {}, deprecated: typeof entry.deprecated === 'string' ? entry.deprecated : undefined,
        manifestKnown: Boolean(data.packages)
      }]];
    }))
  };
}

function pnpmLock(text) {
  const imports = new Map();
  const nodes = new Map();
  const overrides = new Map();
  let section = '', owner = '.', group = '', dependency = '';
  let active;
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^( *)(\S.*?):(?:\s+(.*))?$/);
    if (!match) continue;
    const [, spaces, rawKey, rawValue = ''] = match;
    const depth = spaces.length;
    const key = unquote(rawKey);
    if (depth === 0) {
      section = key; owner = '.'; group = ''; dependency = ''; active = undefined;
    }
    if (section === 'overrides' && depth === 2) {
      const split = key.search(/>\s*(?=[@A-Za-z])/);
      const target = (split > 0 ? key.slice(split + 1) : key).trim().match(npmName)?.[0];
      const selector = split > 0 ? key.slice(0, split).trim() : '';
      if (target) {
        if (!overrides.has(target)) overrides.set(target, []);
        overrides.get(target).push({selector, replacement: unquote(rawValue)});
      }
    }
    if (section === 'packages' || section === 'snapshots') {
      if (depth === 2) {
        const locked = pair(key);
        active = locked?.name ? (nodes.get(key) ?? {...locked, references: []}) : undefined;
        if (active) {
          if (section === 'packages') {
            active.peerRanges ??= {};
            active.engines ??= {};
            active.manifestKnown = true;
          }
          nodes.set(key, active);
        }
        group = '';
      } else if (depth === 4) {
        group = key;
        if (active && group === 'deprecated' && rawValue) active.deprecated = unquote(rawValue);
        if (active && group === 'engines' && rawValue.startsWith('{')) {
          const node = rawValue.match(/(?:^|[{,])\s*node:\s*([^,}]+)/)?.[1];
          if (node) active.engines = {node: unquote(node)};
        }
      } else if (depth === 6 && active && ['dependencies', 'optionalDependencies'].includes(group)) {
        active.references.push([key, unquote(rawValue)]);
      } else if (depth === 6 && active && group === 'peerDependencies') {
        (active.peerRanges ??= {})[key] = unquote(rawValue);
      } else if (depth === 6 && active && group === 'engines') {
        (active.engines ??= {})[key] = unquote(rawValue);
      } else if (depth === 6 && active && group === 'peerDependenciesMeta') {
        dependency = key;
      } else if (depth === 8 && active && group === 'peerDependenciesMeta' && key === 'optional' && rawValue === 'true') {
        (active.optionalPeers ??= []).push(dependency);
      }
      continue;
    }
    const offset = section === 'importers' ? 4 : 0;
    if (section === 'importers' && depth === 2) {
      owner = key; group = ''; dependency = '';
    }
    if (depth === offset && (offset || groups.includes(section))) group = key;
    if (!groups.includes(group)) continue;
    if (depth === offset + 2) dependency = key;
    if ((depth === offset + 2 && rawValue) || (depth === offset + 4 && key === 'version')) {
      if (!imports.has(owner)) imports.set(owner, new Map());
      imports.get(owner).set(dependency, unquote(rawValue));
    }
  }
  const byVersion = new Map();
  for (const [id, entry] of nodes) {
    const key = entry.name + '@' + entry.version;
    if (!byVersion.has(key)) byVersion.set(key, []);
    byVersion.get(key).push(id);
  }
  function lookup(name, reference) {
    if (!reference || /^(?:link|workspace|file|https?):/.test(reference)) return;
    const locked = pair(reference, name);
    if (!locked) return;
    const candidates = [reference, reference.replace(/^npm:/, ''), locked.name + '@' + reference,
      '/' + locked.name + '@' + reference, '/' + locked.name + '/' + reference];
    const id = candidates.find((candidate) => nodes.has(candidate));
    if (id) return id;
    const similar = byVersion.get(locked.name + '@' + locked.version);
    if (similar?.length === 1) return similar[0];
    if (!similar?.length) {
      const id = locked.name + '@' + locked.version;
      nodes.set(id, {...locked, children: []});
      return id;
    }
  }
  for (const [id, entry] of nodes) {
    if (!entry.references) continue;
    const base = byVersion.get(entry.name + '@' + entry.version)?.find((candidate) => nodes.get(candidate)?.manifestKnown);
    const metadata = nodes.get(base);
    if (metadata && !entry.manifestKnown) {
      entry.peerRanges = metadata.peerRanges;
      entry.engines = metadata.engines;
      entry.optionalPeers = metadata.optionalPeers;
      entry.deprecated = metadata.deprecated;
      entry.manifestKnown = true;
    }
    entry.children = entry.references.map(([name, ref]) => lookup(name, ref));
    entry.peerIds = Object.fromEntries(entry.references.filter(([name]) => name in (entry.peerRanges ?? {}))
      .map(([name, ref]) => [name, lookup(name, ref)]));
    entry.overriddenPeers = Object.keys(entry.peerRanges ?? {}).filter((peer) =>
      overrides.get(peer)?.some(({selector, replacement}) => {
        if (replacement !== entry.peerRanges[peer] && !replacement.startsWith('$')) return false;
        if (!selector) return true;
        const parent = selector.match(npmName)?.[0];
        if (parent !== entry.name) return false;
        const range = selector.slice(parent.length + 1);
        return !range || npmSatisfies(entry.version, range) !== false;
      })
    );
    for (const [, name, version] of id.matchAll(/\((@?[^()@]+(?:\/[^()@]+)?)@(\d+\.\d+\.\d+(?:-[\w.-]+)?)/g)) {
      if (name in (entry.peerRanges ?? {}) && !entry.peerIds[name]) entry.peerIds[name] = lookup(name, version);
    }
  }
  return { nodes, direct: (dir, name) => lookup(name, imports.get(dir || '.')?.get(name)) };
}

function yarnLock(text) {
  const nodes = new Map(), selectors = new Map();
  let entry, group;
  for (const line of text.split(/\r?\n/)) {
    if (/^\S.*:$/.test(line) && !line.startsWith('#')) {
      const header = line.slice(0, -1);
      const keys = /["'],\s*["']/.test(header) ?
        header.split(/,\s+/).map(unquote) : unquote(header).split(/,\s*/);
      entry = { name: keys[0].match(npmName)?.[0], refs: [] };
      group = false;
      if (entry.name && !keys[0].includes('@workspace:')) {
        nodes.set(keys[0], entry);
        for (const key of keys) selectors.set(key, keys[0]);
      }
    } else if (entry && /^ {2}\S/.test(line)) {
      const version = line.match(/^  version:?\s+(.+)$/);
      const resolution = line.match(/^  resolution:\s+(.+)$/);
      if (version) entry.version = versionOf(unquote(version[1]));
      if (resolution) {
        const resolved = unquote(resolution[1]).match(/^(.+?)@npm:(\d.*)$/);
        if (resolved) entry.name = resolved[1];
      }
      group = /^  (?:dependencies|optionalDependencies):$/.test(line);
    } else if (entry && group) {
      const dep = line.match(/^ {4}("[^"]+"|'[^']+'|[^:\s]+):?\s+(.+)$/);
      if (dep) entry.refs.push([unquote(dep[1]), unquote(dep[2])]);
    }
  }
  function lookup(name, range) {
    if (typeof range !== 'string') return;
    return selectors.get(name + '@' + range) ?? selectors.get(name + '@npm:' + range);
  }
  for (const [key, record] of nodes) {
    if (!record.version) nodes.delete(key);
    else record.children = record.refs.map(([name, range]) => lookup(name, range));
  }
  return { nodes, direct: (_dir, name, range) => lookup(name, range) };
}

function bunLock(data) {
  const packages = data.packages ?? {};
  function lookup(parent, name) {
    for (let scope = parent; ; scope = scope.replace(/(?:^|\/)@?[^/]+(?:\/[^/]+)?$/, (value) => {
      const bits = value.split('/');
      return bits.at(-2)?.startsWith('@') ? '' : bits.slice(0, -1).join('/');
    }).replace(/\/$/, '')) {
      const key = scope ? scope + '/' + name : name;
      if (packages[key]) return key;
      if (!scope) return;
    }
  }
  const nodes = new Map();
  for (const [key, record] of Object.entries(packages)) {
    if (!Array.isArray(record)) continue;
    const locked = pair(record[0]);
    if (!locked?.name) continue;
    const references = typeof record[2] === 'object' && record[2] !== null ? manifestDeps(record[2]) : {};
    const metadata = typeof record[2] === 'object' && record[2] ? record[2] : {};
    const peerRanges = metadata.peerDependencies ?? {};
    nodes.set(key, {
      ...locked, children: Object.keys(references).map((name) => lookup(key, name)),
      peerRanges, optionalPeers: Object.keys(metadata.peerDependenciesMeta ?? {})
        .filter((name) => metadata.peerDependenciesMeta[name]?.optional),
      peerIds: Object.fromEntries(Object.keys(peerRanges).map((name) => [name, lookup(key, name)])),
      engines: metadata.engines ?? {}
    });
  }
  return {nodes, direct: (dir, name) => {
    const workspace = data.workspaces?.[dir];
    const local = workspace?.name ? workspace.name + '/' + name : undefined;
    return local && nodes.has(local) ? local : lookup('', name);
  }};
}

export function imports(text) {
  const cleaned = text.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (value) => value.startsWith('/') ? value.replace(/[^\n]/g, ' ') : value);
  const matches = /\b(?:import\s*\(\s*|require\s*\(\s*|from\s+|import\s+)(["'])([^"'\s]+)\1/g;
  return [...cleaned.matchAll(matches)].map((match) => ({
    source: match[2], line: 1 + cleaned.slice(0, match.index).split('\n').length - 1
  }));
}

export function audit(root, selected = []) {
  root = realpathSync(root);
  function read(file) {
    try {
      const path = join(root, file);
      const actual = realpathSync(path);
      if (relative(root, actual).startsWith('..') || !statSync(actual).isFile()) return '';
      return readFileSync(actual, 'utf8');
    } catch { return ''; }
  }
  function walk(dir = '') {
    return readdirSync(join(root, dir), {withFileTypes: true}).flatMap((entry) => {
      const path = posix.join(dir, entry.name);
      if (ignored.test(path)) return [];
      if (entry.isDirectory()) return walk(path);
      return entry.isFile() ? [path] : [];
    });
  }
  let listed;
  try {
    listed = execFileSync('git', ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '.'],
      {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore']}).split('\0').filter(Boolean);
  } catch { listed = walk(); }
  const files = new Set(listed.filter((file) => !ignored.test(file) &&
    !/(^|\/)(?:env(?:[.-]|$)|[^/]*\.(?:pem|key|p12))/.test(file)));
  const manifests = new Map();
  const configs = new Map();
  for (const file of files) {
    if (posix.basename(file) === 'package.json') {
      try { manifests.set(posix.dirname(file), JSON.parse(read(file))); } catch {}
    } else if (/(^|\/)(tsconfig(?:\.[^/]+)?|jsconfig)\.json$/.test(file)) {
      try { configs.set(file, jsonc(read(file))); } catch {}
    }
  }
  const ownedBy = new Map();
  const app = (dir, manifest) => {
    const scripts = Object.values(manifest.scripts ?? {}).join(' ');
    return /(?:^|\/)(?:apps|web|worker|server|frontend|backend|dashboard|api)(?:\/[^/]+)?$/.test(dir) ||
      /\b(?:next (?:dev|start)|remix (?:dev|serve)|nuxt (?:dev|start)|astro (?:dev|preview)|vite (?:dev|preview))\b/.test(scripts);
  };
  const candidateApps = [...manifests].filter(([dir, manifest]) => app(dir, manifest)).map(([dir]) => dir);
  const scopes = selected.length ? selected.map((dir) => posix.normalize(dir).replace(/\/$/, '') || '.') :
    candidateApps.length ? candidateApps : ['.'];
  for (const dir of scopes) if (dir !== '.' && !manifests.has(dir)) throw new Error('Scope must name a workspace with package.json.');
  function owner(file) {
    if (ownedBy.has(file)) return ownedBy.get(file);
    let dir = posix.dirname(file);
    while (dir !== '.' && !manifests.has(dir)) dir = posix.dirname(dir);
    ownedBy.set(file, dir);
    return dir;
  }
  const sourceFiles = new Set([...files].filter((file) => sourceExtension.test(file)));
  const workspaceByName = new Map([...manifests].filter(([, value]) => value.name).map(([dir, manifest]) => [manifest.name, dir]));
  function resolveFile(base) {
    const ext = base.match(sourceExtension)?.[0];
    const bare = ext ? base.slice(0, -ext.length) : base;
    return [base, ...['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte']
      .flatMap((extension) => [bare + extension, posix.join(base, 'index' + extension)])]
      .find((file) => sourceFiles.has(file));
  }
  function compilerConfig(file, seen = new Set()) {
    if (seen.has(file) || !configs.has(file)) return {};
    seen.add(file);
    const config = configs.get(file);
    const options = config.compilerOptions ?? {};
    const dir = posix.dirname(file);
    const extended = typeof config.extends === 'string' ?
      posix.normalize(posix.join(dir, config.extends)) : '';
    const inherited = compilerConfig(extended.endsWith('.json') ? extended : extended + '.json', seen);
    return {
      base: 'baseUrl' in options ? posix.join(dir, options.baseUrl) : inherited.base,
      paths: options.paths ?? inherited.paths,
      pathDir: options.paths ? dir : inherited.pathDir
    };
  }
  const scopeConfigs = new Map();
  function configFor(dir) {
    if (!scopeConfigs.has(dir)) {
      const candidates = ['tsconfig.json', 'jsconfig.json'].map((file) => posix.join(dir, file));
      const candidate = candidates.find((file) => configs.has(file));
      scopeConfigs.set(dir, candidate ? compilerConfig(candidate) : dir === '.' ? {} : configFor(posix.dirname(dir)));
    }
    return scopeConfigs.get(dir);
  }
  function local(file, target) {
    if (target.startsWith('.')) return resolveFile(posix.join(posix.dirname(file), target));
    const config = configFor(owner(file));
    for (const [key, values] of Object.entries(config.paths ?? {})) {
      const [prefix, suffix] = key.split('*');
      const isWildcard = suffix !== undefined;
      if (isWildcard ? !target.startsWith(prefix) || !target.endsWith(suffix) : key !== target) continue;
      const matched = isWildcard ? target.slice(prefix.length, target.length - suffix.length) : '';
      for (const value of values) {
        const found = resolveFile(posix.join(config.base ?? config.pathDir, value.replace('*', matched)));
        if (found) return found;
      }
    }
    if (config.base) {
      const found = resolveFile(posix.join(config.base, target));
      if (found) return found;
    }
    const name = target.match(npmName)?.[0];
    const dir = workspaceByName.get(name);
    if (!dir) return;
    const manifest = manifests.get(dir);
    const subpath = target.slice(name.length);
    const exports = manifest.exports ?? {};
    const exported = exports['.' + subpath] ?? (!subpath ? exports : undefined);
    function strings(value) {
      if (typeof value === 'string') return [value];
      return value && typeof value === 'object' ? Object.entries(value)
        .filter(([key]) => !key.startsWith('.') && key !== 'types').flatMap(([, item]) => strings(item)) : [];
    }
    const candidates = [
      ...strings(exported), ...Object.entries(exports).flatMap(([key, value]) => {
        if (!key.endsWith('*') || !('.' + subpath).startsWith(key.slice(0, -1))) return [];
        return strings(value).map((path) => path.replace('*', ('.' + subpath).slice(key.length - 1)));
      }),
      ...(subpath ? ['src' + subpath, subpath.slice(1)] : [manifest.module, manifest.main, 'src/index', 'index'])
    ];
    for (const candidate of candidates.filter((item) => typeof item === 'string')) {
      const found = resolveFile(posix.join(dir, candidate)) ??
        resolveFile(posix.join(dir, candidate.replace(/^\.\/(?:dist|build)\//, 'src/')));
      if (found) return found;
    }
  }
  const reverse = new Map();
  const externals = new Map();
  for (const file of sourceFiles) {
    for (const {source, line} of imports(read(file))) {
      const target = local(file, source);
      if (target) {
        if (!reverse.has(target)) reverse.set(target, new Set());
        reverse.get(target).add(file);
        continue;
      }
      const name = source.match(npmName)?.[0];
      if (name && !workspaceByName.has(name) && !source.startsWith('.') &&
          (Object.hasOwn(manifestDeps(manifests.get(owner(file)) ?? {}), name) ||
           Object.hasOwn(manifestDeps(manifests.get('.') ?? {}), name))) {
        if (!externals.has(name)) externals.set(name, new Map());
        externals.get(name).set(file, line);
      }
    }
  }
  const scoped = (file) => scopes.some((dir) => dir === '.' ? owner(file) === '.' : file.startsWith(dir + '/'));
  const connected = new Set(scopes);
  const ranked = [];
  for (const [name, origin] of externals) {
    const queue = [...origin.keys()];
    const affected = new Set(queue);
    for (const file of queue) for (const parent of reverse.get(file) ?? []) {
      if (!affected.has(parent)) {
        affected.add(parent);
        queue.push(parent);
      }
    }
    const reachable = queue.filter(scoped);
    if (!reachable.length) continue;
    for (const file of origin.keys()) connected.add(owner(file));
    const example = [...origin].find(([file]) => scoped(file)) ?? [...origin][0];
    ranked.push({name, reach: reachable.length, directFiles: [...origin.keys()].filter(scoped).length,
      example: {file: example[0], line: example[1]},
      downstream: reachable.filter((file) => !origin.has(file)).slice(0, 2)});
  }
  // Follow manifest workspace dependencies even when a runtime entrypoint is loaded indirectly.
  for (const dir of connected) for (const [name, ref] of Object.entries(manifestDeps(manifests.get(dir) ?? {}))) {
    if (workspaceByName.has(name) && /^(workspace:|link:|file:|\*)/.test(ref)) connected.add(workspaceByName.get(name));
  }
  ranked.sort((left, right) => right.reach - left.reach || left.name.localeCompare(right.name));
  const lockNames = {'npm':['npm-shrinkwrap.json','package-lock.json'], pnpm:['pnpm-lock.yaml'], yarn:['yarn.lock'], bun:['bun.lock','bun.lockb']};
  const preferred = manifests.get('.')?.packageManager?.split('@')[0];
  const order = [...new Set([...(lockNames[preferred] ?? []), ...Object.values(lockNames).flat()])];
  const lockfile = order.find((name) => files.has(name));
  let lock;
  const warnings = [];
  if (lockfile) {
    const text = read(lockfile);
    try {
      if (lockfile === 'pnpm-lock.yaml') lock = pnpmLock(text);
      else if (lockfile === 'yarn.lock') lock = yarnLock(text);
      else if (lockfile === 'bun.lock') lock = bunLock(jsonc(text));
      else if (lockfile === 'bun.lockb') {
        const converted = execFileSync('bun', ['bun.lockb'], {cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore']});
        lock = yarnLock(converted);
        warnings.push('Binary Bun lock decoded using the local Bun executable.');
      } else lock = npmLock(JSON.parse(text));
      if (!lock.nodes.size) warnings.push('No versioned packages parsed from the lockfile.');
    } catch { warnings.push('Lockfile could not be parsed. Binary bun.lockb requires the local Bun reader.'); }
  } else warnings.push('No supported root lockfile found. Inspect independently locked applications from their own roots.');
  const roots = new Set(), direct = [], unresolved = [], workspacePeers = [];
  for (const dir of connected) {
    const manifest = manifests.get(dir);
    if (!manifest) continue;
    for (const [name, range] of Object.entries(manifestDeps(manifest))) {
      const workspace = workspaceByName.get(name);
      if (workspace && /^(workspace:|link:|file:|\*$)/.test(range)) {
        const linked = manifests.get(workspace);
        for (const [peer, constraint] of Object.entries(linked.peerDependencies ?? {})) {
          const requested = manifestDeps(manifest)[peer];
          if (requested === undefined) continue;
          const binding = lock?.nodes.get(lock.direct(dir, peer, requested));
          if (binding && npmSatisfies(binding.version, constraint) === false) {
            workspacePeers.push({type:'peer', name, version:linked.version ?? null,
              instance:workspace, consumer:dir, peer, constraint, installed:binding.version});
          }
        }
        continue;
      }
      const id = lock?.direct(dir, name, range);
      const value = lock?.nodes.get(id);
      if (!value) {
        unresolved.push({workspace:dir, name});
        continue;
      }
      roots.add(id);
      const group = groups.find((key) => Object.hasOwn(manifest[key] ?? {}, name));
      const imported = [...(externals.get(name) ?? [])].find(([file]) => owner(file) === dir);
      direct.push({workspace: dir, requestedName: name, name: value.name, version: value.version, group, instance: id,
        ...(imported ? {importHint: {file:imported[0], line:imported[1]}} : {})});
    }
  }
  const closure = new Set(roots);
  for (const id of closure) for (const child of lock.nodes.get(id)?.children ?? []) {
    if (lock.nodes.has(child)) closure.add(child);
  }
  const pairs = (entries) => [...new Map(entries.map(({name, version}) => [name + '@' + version, {name, version}])).values()];
  const inventory = pairs([...closure].map((id) => lock.nodes.get(id)));
  const lockInventory = pairs([...(lock?.nodes.values() ?? [])]);
  const instances = [...closure].map((id) => {
    const node = lock.nodes.get(id);
    return {
      id, name: node.name, version: node.version, manifestKnown: node.manifestKnown ?? false,
      engines: node.engines ?? {}, peerRanges: node.peerRanges ?? {}, optionalPeers: node.optionalPeers ?? [],
      overriddenPeers: node.overriddenPeers ?? [], ...(node.deprecated ? {deprecated: node.deprecated} : {}),
      children: (node.children ?? []).filter(Boolean),
      peerBindings: Object.fromEntries(Object.entries(node.peerIds ?? {}).flatMap(([name, peerId]) => {
        const target = lock.nodes.get(peerId);
        return target ? [[name, {name: target.name, version: target.version}]] : [];
      }))
    };
  });
  const runtimeFiles = listed.filter((file) => /(?:^|\/)(?:Dockerfile[^/]*|[^/]+\.Dockerfile|\.nvmrc|\.node-version|\.tool-versions|mise\.toml|(?:docker-)?compose[^/]*\.ya?ml|[^/]+-compose\.ya?ml)$|^\.github\/workflows\/.*\.ya?ml$/.test(file));
  const core = ranked.map((row) => ({
    ...row, resolutions: direct.filter((item) => item.requestedName === row.name)
  }));
  return {lockfile: lockfile ?? null, candidateApps, scopes, connectedWorkspaces: [...connected],
    sourceFiles: [...sourceFiles].filter(scoped).length, warnings, core, direct, inventory, lockInventory, unresolved, instances,
    workspacePeers, runtimeFiles};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [root = '.', ...scopes] = process.argv.slice(2);
  try { console.log(JSON.stringify(audit(root, scopes))); }
  catch (error) {
    console.error(cliFailure(error, 'Inventory failed. Check the repository root and workspace paths.'));
    process.exitCode = 1;
  }
}
