import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function traceDependency({instances, direct}, name, version) {
  const parents = new Map();
  for (const {id, children} of instances) {
    for (const child of children) {
      if (!parents.has(child)) parents.set(child, []);
      parents.get(child).push(id);
    }
  }

  return instances.filter((node) => node.name === name && node.version === version)
    .map(({id}) => {
      const queue = [id];
      const towardMatch = new Map([[id, null]]);
      for (const child of queue) {
        for (const parent of parents.get(child) ?? []) {
          if (towardMatch.has(parent)) continue;
          towardMatch.set(parent, child);
          queue.push(parent);
        }
      }

      const examples = new Map();
      for (const {workspace, requestedName, group, instance} of direct) {
        if (!towardMatch.has(instance)) continue;
        const chain = [];
        for (let current = instance; current !== null; current = towardMatch.get(current)) {
          chain.push(current);
        }
        const key = JSON.stringify([workspace, group, requestedName]);
        const previous = examples.get(key);
        if (!previous || chain.length < previous.chain.length) {
          examples.set(key, {workspace, group, requestedName, chain});
        }
      }
      return {instance: id, importers: [...examples.values()]};
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [inventoryFile, name, version] = process.argv.slice(2);
    if (!inventoryFile || !name || !version) throw new Error('Missing query.');
    const inventory = JSON.parse(readFileSync(inventoryFile, 'utf8'));
    console.log(JSON.stringify(traceDependency(inventory, name, version)));
  } catch {
    console.error('Use dependency-trace.mjs INVENTORY NAME VERSION.');
    process.exitCode = 1;
  }
}
