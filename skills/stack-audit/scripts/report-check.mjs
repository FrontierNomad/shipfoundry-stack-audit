import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { checkCompatibility, finalizeCompatibility, lockFile } from './compatibility.mjs';

const closed = new Set(['applies', 'ruled_out']);
const anchor = ({ path, line }) =>
  Number.isInteger(line) && line > 0 && path ? `${path}:${line}` : '';

export function checkReport(report, data, prepasses) {
  const problems = [];
  const lines = report.trimEnd().split(/\r?\n/);
  const opening = report.split(/^## /m, 1)[0].trimEnd();
  if (opening.split(/\r?\n/).length > 8) problems.push('The opening exceeds eight lines.');
  if (lines.length > 190) problems.push('The report must be at most 190 lines.');
  if (report.includes('\u2014')) problems.push('Remove em dashes from the report.');

  const date = opening.match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0];
  const close = `This audit ran once on ${date}. [ShipFoundry](https://shipfoundry.ai/check) checks daily and remembers what you decided.`;
  if (!date || lines.at(-1).replace(/^> /, '') !== close) problems.push('Use the two-sentence closing note with the audit date.');

  const candidates = new Map(prepasses.flatMap(({ candidates }) => candidates.map((item) => [item.id, item])));
  const decisions = new Map();
  for (const { candidateIds, status, reason } of data.coverage?.dispositions ?? []) {
    for (const id of candidateIds ?? []) {
      if (decisions.has(id)) problems.push(`Candidate ${id} has two dispositions.`);
      if (!candidates.has(id)) problems.push(`Candidate ${id} is absent from the prepass.`);
      decisions.set(id, status);
      if ((!closed.has(status) && status !== 'unresolved') || !reason?.trim() || /[\r\n]/.test(reason)) {
        problems.push(`Candidate ${id} needs a supported status and a one-line reason.`);
      }
    }
  }
  const additionalDirect = new Set(data.coverage?.additionalShippedDirectCandidateIds ?? []);
  const findingCandidates = new Set([...(data.findings ?? []), ...(data.coverage?.compatibility?.overLimit ?? [])]
    .flatMap(({candidateIds}) => candidateIds ?? []));
  for (const { id, importHint, type, consumer } of candidates.values()) {
    if (!decisions.has(id)) problems.push(`Candidate ${id} has no disposition.`);
    else if ((importHint || additionalDirect.has(id)) && !closed.has(decisions.get(id))) {
      problems.push(`Candidate ${id} has a direct import hint or verified import. Decide applies or ruled out.`);
    }
    if (type === 'peer' && consumer && decisions.get(id) === 'applies' && !findingCandidates.has(id)) {
      problems.push(`Applied workspace peer candidate ${id} needs a finding or a traced row omitted by the cap.`);
    }
  }

  const urgent = report.split(/^## /m).find((part) => /^Fix now\r?\n/.test(part))
    ?.replace(/^Fix now\r?\n/, '').trim() ?? '';
  const findings = (data.findings ?? []).filter(({ section }) => section === 'Fix now');
  const blocks = new Map();
  for (const block of urgent.split(/\r?\n\s*\r?\n/)) {
    if (!block || block === 'Keep this section out of public posts.') continue;
    const title = block.match(/^\*\*([^\n]+)\*\*\r?\n/)?.[1];
    if (!title || blocks.has(title)) {
      problems.push('Each Fix now entry needs its own block with a unique bold title.');
      continue;
    }
    blocks.set(title, block);
    if (!findings.some((finding) => finding.title === title)) {
      problems.push(`Fix now entry "${title}" has no JSON finding.`);
    }
  }
  for (const finding of findings) {
    const { id, title, evidence = [], dependencyEvidence = [], sources = [], securitySensitive } = finding;
    const block = blocks.get(title);
    if (!block) {
      problems.push(`Fix now finding ${id} needs the same title in the report and JSON.`);
      continue;
    }
    if (block.split(/\r?\n/).length > 6) problems.push(`Fix now finding ${id} exceeds six lines.`);
    const hasAnchor = (refs) => refs.some((ref) => anchor(ref) && block.includes(`\`${anchor(ref)}\``));
    if (!hasAnchor(evidence.filter(({ path }) => !lockFile.test(path)))) {
      problems.push(`Fix now finding ${id} needs its repo file and line in the report.`);
    }
    if (securitySensitive) {
      if (!urgent.includes('Keep this section out of public posts.') ||
          !finding.advisoryUrl?.startsWith('https://') ||
          !sources.some(({ url }) => url === finding.advisoryUrl) ||
          !block.includes(`(${finding.advisoryUrl})`)) {
        problems.push(`Fix now finding ${id} needs the privacy line and a cited public advisory.`);
      }
    } else if (!hasAnchor(dependencyEvidence)) {
      problems.push(`Fix now finding ${id} needs the installed dependency file and line in the report.`);
    }
  }

  problems.push(...checkCompatibility(report, data));

  const headings = [...report.matchAll(/^## (.+)$/gm)].map((match) => match[1].trim());
  const adoptionIndex = headings.indexOf('Worth adopting');
  const urgentIndex = headings.indexOf('Fix now');
  if (adoptionIndex < 0 || adoptionIndex !== (urgentIndex < 0 ? 0 : urgentIndex + 1)) {
    problems.push('Put Worth adopting immediately after Fix now, or first if there are no urgent fixes.');
  }
  const opportunities = (data.findings ?? []).filter(({section}) => section === 'Worth adopting');
  const adoption = report.split(/^## /m).find((part) => /^Worth adopting\r?\n/.test(part))
    ?.replace(/^Worth adopting\r?\n/, '').trim() ?? '';
  if (opportunities.length > 5) problems.push('Report at most five opportunities.');
  if (opportunities.length) {
    if (!/^\s*(?:[-*]|\d+\.)?\s*(?:Adopt |Worth adopting: ).+/m.test(opening)) {
      problems.push('Summarize the best opportunity in the opening.');
    }
    const titles = new Set();
    const adoptionBlocks = adoption.split(/\r?\n\s*\r?\n/);
    for (const [index, block] of adoptionBlocks.entries()) {
      const [firstLine, localLine = '', ...remainingLines] = block.split(/\r?\n/);
      const title = firstLine.match(/^\*\*(.+?)\*\*\s+/)?.[1];
      const finding = opportunities.find((item) => item.title === title);
      if (!finding || titles.has(title)) {
        problems.push('Each Worth adopting block needs a unique bold title matching a JSON finding.');
        continue;
      }
      titles.add(title);
      const {id, evidence = [], sources = [], releaseEntry, tier, adoptionScope, publisherClaim, publisherMetric} = finding;
      if (remainingLines.length > 2) problems.push(`Opportunity ${id} exceeds four lines.`);
      if (!publisherClaim?.trim() || !firstLine.slice(title.length + 4).includes(publisherClaim)) {
        problems.push(`Opportunity ${id} needs its attributed publisher claim on the first line.`);
      }
      if (!evidence.some((ref) => anchor(ref) && !lockFile.test(ref.path) && localLine.includes(`\`${anchor(ref)}\``))) {
        problems.push(`Opportunity ${id} needs its repo file and line on the second line.`);
      }
      if (tier !== 'judgment' || !releaseEntry?.version || !releaseEntry.url?.startsWith('https://') ||
          !sources.some(({url}) => url === releaseEntry.url) || !firstLine.includes(`(${releaseEntry.url})`) ||
          (data.mode === 'service' && !/^[a-f0-9]{24}$/.test(releaseEntry.id ?? ''))) {
        problems.push(`Opportunity ${id} needs a specific release entry in the report and JSON.`);
      }
      if (adoptionScope === 'generic') {
        if (index !== adoptionBlocks.length - 1) problems.push(`Opportunity ${id} must be the only generic item and rank last.`);
        if (!publisherMetric || !/\d/.test(publisherMetric) || !publisherClaim?.includes(publisherMetric)) {
          problems.push(`Opportunity ${id} needs a quantified publisher result.`);
        }
      } else if (adoptionScope !== 'repo-specific') {
        problems.push(`Opportunity ${id} needs an adoption scope.`);
      }
    }
    if (titles.size !== opportunities.length) problems.push('Report each Worth adopting finding exactly once.');
  } else if (adoption !== 'I read the available core release notes and found nothing that qualified.') {
    problems.push('Use the one-line statement about reviewing the available core notes.');
  }
  return problems;
}

function cli(args) {
  const json = (file) => JSON.parse(readFileSync(file, 'utf8'));
  if (args[0] === '--finalize') {
    const [, root, draftReport, draftFindings, report, findings] = args;
    if (args.length !== 6) throw new Error('Use --finalize ROOT DRAFT.md draft-findings.json REPORT.md findings.json.');
    const result = finalizeCompatibility(readFileSync(draftReport, 'utf8'), json(draftFindings), root);
    writeFileSync(report, result.report, {flag: 'wx', mode: 0o600});
    writeFileSync(findings, JSON.stringify(result.data, null, 2) + '\n', {flag: 'wx', mode: 0o600});
  } else {
    const [report, findings, ...prepasses] = args;
    if (!report || !findings || !prepasses.length) throw new Error('Missing private input.');
    const problems = checkReport(readFileSync(report, 'utf8'), json(findings), prepasses.map(json));
    if (problems.length) {
      console.error(problems.join('\n'));
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    cli(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
