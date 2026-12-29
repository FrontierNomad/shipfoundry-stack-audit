import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export const compatibilitySection = 'Unsupported combinations';
// A safety valve against runaway tables. Every traced row in the measured
// repos fits under it, so the evidence gate decides what is reported.
export const compatibilityLimit = 30;
export const lockFile = /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?)$/;

const ranks = ['shown-failure', 'shipped-path', 'supported-tool'];
const ownerKinds = ['import', 'tool', 'runtime'];
const columns = ['Package', 'Installed version', 'Expected peer', 'Bound version', 'Consequence'];
const present = (value) => typeof value === 'string' && Boolean(value.trim()) && !/[\r\n\u2014]/.test(value);
const cell = (value) => value.replaceAll('|', '\\|');
const compare = (a, b) => ranks.indexOf(a.compatibility.rank) - ranks.indexOf(b.compatibility.rank) ||
  Number(b.tier === 'must') - Number(a.tier === 'must') || (a.id < b.id ? -1 : Number(a.id > b.id));

function rowCells(finding) {
  const { expected, bound, consequence } = finding.compatibility ?? {};
  return [finding.package, finding.installedVersion, expected, bound, consequence];
}

export function hasCompatibilityOwner({ compatibility, evidence = [] }, readLine) {
  const owner = compatibility?.owner;
  if (!owner || !ownerKinds.includes(owner.kind) || !present(owner.excerpt) ||
      !present(owner.path) || isAbsolute(owner.path) || lockFile.test(owner.path) ||
      /(?:^|\/)(?:\.\.?|\.git|node_modules)(?:\/|$)/.test(owner.path) ||
      !Number.isInteger(owner.line) || owner.line < 1 ||
      !evidence.some((ref) => ref.path === owner.path && ref.line === owner.line && present(ref.claim))) {
    return false;
  }
  return !readLine || readLine(owner.path, owner.line)?.trim() === owner.excerpt.trim();
}

function readRepoLines(root) {
  const base = realpathSync(root);
  const files = new Map();
  return (path, line) => {
    if (!files.has(path)) {
      let lines;
      try {
        const file = realpathSync(resolve(base, path));
        const fromRoot = relative(base, file);
        if (fromRoot && fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot)) {
          lines = readFileSync(file, 'utf8').split(/\r?\n/);
        }
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)) throw error;
      }
      files.set(path, lines);
    }
    return files.get(path)?.[line - 1];
  };
}

export function compatibilityTable(findings) {
  if (!findings.length) return '';
  const row = (values) => `| ${values.map(cell).join(' | ')} |`;
  return [row(columns), row(columns.map(() => '---')), ...findings.map((finding) => {
    const cells = rowCells(finding);
    const {path, line} = finding.compatibility.owner;
    cells[4] += ` (\`${path}:${line}\`)`;
    return row(cells);
  })].join('\n');
}

export function compatibilityCoverage({ untraced, overLimit }) {
  const candidateCount = (groups) =>
    new Set(groups.flatMap(({candidateIds}) => candidateIds ?? [])).size;
  return `Compatibility: ${untraced.length} mismatches (${candidateCount(untraced)} candidate IDs) with no traced use in this repo and ${overLimit.length} beyond the ${compatibilityLimit}-row cap (${candidateCount(overLimit)} candidate IDs) were left out.`;
}

export function finalizeCompatibility(report, data, root) {
  if (/^## Unsupported combinations\s*$/m.test(report) || /^Compatibility: /m.test(report) || data.coverage?.compatibility) {
    throw new Error('Start with the original drafts. The finalizer writes the table and its Coverage line.');
  }
  const coverageHeading = /^## Coverage[ \t]*\r?$/gm;
  if ([...report.matchAll(coverageHeading)].length !== 1) throw new Error('The draft report needs one Coverage heading.');

  const readLine = readRepoLines(root);
  const eligible = [];
  const untraced = [];
  const others = [];
  const receipt = ({id, candidateIds = []}) => ({id, candidateIds});
  const ids = new Set();
  for (const finding of data.findings) {
    if (finding.section !== compatibilitySection) {
      others.push(finding);
      continue;
    }
    if (!present(finding.id) || ids.has(finding.id)) throw new Error('Give each compatibility proposal a unique ID.');
    ids.add(finding.id);
    if (!hasCompatibilityOwner(finding, readLine)) {
      untraced.push(receipt(finding));
      continue;
    }
    if (!ranks.includes(finding.compatibility.rank) || !rowCells(finding).every(present)) {
      throw new Error(`Complete the table fields and rank for compatibility proposal ${finding.id}.`);
    }
    eligible.push(finding);
  }
  eligible.sort(compare);
  const delivered = eligible.slice(0, compatibilityLimit);
  const omitted = {untraced, overLimit: eligible.slice(compatibilityLimit).map(receipt)};
  const table = compatibilityTable(delivered);
  const heading = table ? `## ${compatibilitySection}\n\n${table}\n\n` : '';
  const before = /^## (?:Overdue upgrades|Coverage)[ \t]*\r?$/m;
  const markdown = report.replace(before, (line) => heading + line)
    .replace(/^## Coverage[ \t]*\r?\n(?:[ \t]*\r?\n)*/m, `## Coverage\n\n${compatibilityCoverage(omitted)}\n\n`);
  return {report: markdown, data: {...data,
    coverage: {...data.coverage, compatibility: omitted}, findings: [...others, ...delivered]}};
}

export function checkCompatibility(report, data) {
  const problems = [];
  const findings = (data.findings ?? []).filter(({section}) => section === compatibilitySection);
  const omitted = data.coverage?.compatibility;
  const sections = report.split(/^## /m);
  const tables = sections.filter((part) => /^Unsupported combinations\r?\n/.test(part));
  if (findings.length > compatibilityLimit) problems.push(`Report at most ${compatibilityLimit} compatibility rows.`);
  const badOwner = findings.filter((finding) => !hasCompatibilityOwner(finding));
  for (const {id} of badOwner) {
    problems.push(`Compatibility finding ${id} has no owning import, tool or runtime anchor. Leave it out.`);
  }
  const complete = !badOwner.length && findings.every((finding) => rowCells(finding).every(present) &&
    ranks.includes(finding.compatibility.rank));
  if (!complete || (findings.some((finding, index) => index > 0 && compare(findings[index - 1], finding) > 0)) ||
      tables.length !== Number(Boolean(findings.length)) ||
      (tables[0] && tables[0].split(/\r?\n/).slice(1).join('\n').trim() !== compatibilityTable(findings))) {
    problems.push('Use the finalized compatibility table verbatim.');
  }
  const coverage = sections.find((part) => /^Coverage\r?\n/.test(part)) ?? '';
  if (!Array.isArray(omitted?.untraced) || !Array.isArray(omitted?.overLimit) ||
      coverage.split(/\r?\n/).filter((line) => line.startsWith('Compatibility: ')).join('\n') !==
        compatibilityCoverage(omitted)) {
    problems.push('Use the finalized compatibility omission count in Coverage.');
  }
  return problems;
}
