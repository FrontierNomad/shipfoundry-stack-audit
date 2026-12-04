// npm comparator syntax used by peerDependencies and engines. Unknown
// protocols and malformed constraints are returned as unresolved.
const versionPattern = /^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?(?:\+[\w.-]+)?$/;
const partialPattern = /^v?(\d+|[x*])(?:\.(\d+|[x*]))?(?:\.(\d+|[x*]))?(?:-([\w.-]+))?(?:\+[\w.-]+)?$/i;

function compare(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return Math.sign(a[i] - b[i]);
  if (!a[3] || !b[3]) return a[3] ? -1 : b[3] ? 1 : 0;
  const left = a[3].split('.'), right = b[3].split('.');
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const x = left[i], y = right[i];
    if (x === y) continue;
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
    if (xn && yn) return x.length === y.length ? (x < y ? -1 : 1) : Math.sign(x.length - y.length);
    if (xn !== yn) return xn ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function partial(value) {
  const match = value.match(partialPattern);
  if (!match) return null;
  const fields = match.slice(1, 4);
  const firstWildcard = fields.findIndex((part) => !/^\d+$/.test(part ?? ''));
  const width = firstWildcard < 0 ? 3 : firstWildcard;
  if (match[4] && width !== 3) return null;
  const base = fields.map((part, index) => index < width ? Number(part) : 0);
  if (!base.every(Number.isSafeInteger)) return null;
  return {width, low: [...base, match[4]], high: width ? boundary(base, width - 1) : null};
}

function boundary(base, index) {
  return [0, 1, 2].map((part) => part < index ? base[part] : part === index ? base[part] + 1 : 0)
    .concat('0');
}

function comparators(token) {
  const [, operator, value] = token.match(/^(<=|>=|[<>~=^])?(.*)$/);
  const range = partial(value);
  if (!range) return null;
  const {low, high, width} = range;
  if (!width) return operator === '<' || operator === '>' ? [['<', [0, 0, 0, '0']]] : [];
  if (operator === '~' || operator === '^') {
    const stable = [low[0], low[1], low[2]];
    const firstNonzero = stable.findIndex(Boolean);
    const index = operator === '~' ? Math.min(1, width - 1) :
      firstNonzero < 0 ? width - 1 : firstNonzero;
    return [['>=', low], ['<', boundary(stable, index)]];
  }
  if (width === 3) return [[operator || '=', low]];
  if (operator === '<') return [['<', [...low.slice(0, 3), '0']]];
  if (operator === '<=') return [['<', high]];
  if (operator === '>') return [['>=', high.slice(0, 3)]];
  if (operator === '>=') return [['>=', low]];
  return [['>=', low], ['<', high]];
}

function parseSet(range) {
  const hyphen = range.trim().match(/^(\S+)\s+-\s+(\S+)$/);
  if (hyphen) {
    const left = partial(hyphen[1]), right = partial(hyphen[2]);
    if (!left || !right) return null;
    return [
      ...(left.width ? [['>=', left.low]] : []),
      ...(right.width === 3 ? [['<=', right.low]] : right.high ? [['<', right.high]] : [])
    ];
  }
  const tokens = range.trim().replace(/([<>=~^]+)\s+/g, '$1').split(/\s+/).filter(Boolean);
  const parsed = tokens.map(comparators);
  return parsed.includes(null) ? null : parsed.flat();
}

export function npmSatisfies(version, range) {
  const parts = typeof version === 'string' && version.match(versionPattern);
  if (!parts || typeof range !== 'string') return null;
  const installed = [Number(parts[1]), Number(parts[2]), Number(parts[3]), parts[4]];
  let unknown = false;
  for (const term of range.split('||')) {
    const tests = parseSet(term);
    if (!tests) { unknown = true; continue; }
    if (installed[3] && !tests.some(([, target]) => target[3] && target.slice(0, 3)
      .every((part, index) => part === installed[index]))) continue;
    if (tests.every(([op, target]) => {
      const cmp = compare(installed, target);
      return op === '=' ? cmp === 0 : op === '>' ? cmp > 0 : op === '<' ? cmp < 0 :
        op === '>=' ? cmp >= 0 : cmp <= 0;
    })) return true;
  }
  return unknown ? null : false;
}
