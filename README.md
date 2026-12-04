# ShipFoundry Stack Audit

This free, MIT-licensed skill reads release notes for the dependencies your JavaScript and TypeScript repo uses. The report flags urgent fixes and changes worth adopting, with the file and line that tie each finding to your code.

## Run it

In the repo you want audited, with Node.js 22 or later:

```bash
npx skills add FrontierNomad/shipfoundry-stack-audit
```

Then tell your coding agent:

```text
Run the stack audit on this repo.
```

The installer copies the skill into your agent's skills folder. It works with Claude Code, Codex, Cursor and other agents that read skills. There is nothing else to set up.

## What leaves your machine

Your agent reads the checkout locally. If you approve the preview, ShipFoundry receives public package names and exact versions. Of that package data, the server keeps only names. Offline mode makes zero requests to ShipFoundry and reads public sources directly. For audit lookups without network access, ask for local evidence only. Your agent provider handles its own data separately.

## What you get

`stack-audit/REPORT.md` links upstream evidence and lists gaps. For example, the ShipFoundry report matched a worker's `triggerAndWait` call to an upstream fix. [Trigger.dev 4.9.0 release notes](https://trigger.dev/changelog/v4-9-0)

Seven audits ran against the production service across four codebases.

| Section | Findings that held under manual review |
| --- | ---: |
| Fix now | 54 of 54 |
| Overdue upgrades | 49 of 49 |
| Worth adopting | 14 of 14 |

The audit caught 15 of 17 hand-listed must-fix items. The two missed items have public advisory records that are no longer retrievable.

Budget about 15 to 25 minutes of agent time and 5 to 21 million input tokens, mostly cached in our runs. This static audit supports npm, pnpm, Yarn and Bun lockfiles. Confirm generated entry points and custom aliases against your build.

## From ShipFoundry

The skill works on its own. Run it again whenever you need a fresh report. Paid ShipFoundry checks the tools you track daily and remembers what you decided. [See ShipFoundry](https://shipfoundry.ai/check)

## Other ways to run it

Without installing anything, clone this repo, open the repo you want audited in your agent, and paste this with the path to your clone:

```text
Follow /absolute/path/to/shipfoundry-stack-audit/skills/stack-audit/SKILL.md and audit this checkout.
```

Keep the skill directory and its bundled scripts together. If the repository contains several product apps, say which ones to include.

As a Claude Code plugin:

```text
/plugin marketplace add FrontierNomad/shipfoundry-stack-audit
/plugin install shipfoundry-stack-audit@shipfoundry
```

Then run `/shipfoundry-stack-audit:stack-audit` from the repo you want audited. [Claude Code plugin docs](https://code.claude.com/docs/en/discover-plugins)

## The report

The agent writes `stack-audit/REPORT.md` and `stack-audit/findings.json`. **Worth adopting** ranks up to five changes. Each item leads with the publisher's specific claim and links the release entry, then shows the file and line where the change matters and gives a check. Fixes for a behavior the repo uses and options that replace local workarounds come first. A generic item needs a publisher benchmark and goes last. **Unsupported combinations** includes up to 30 rows, each with a traced owning import, tool or runtime path. **Coverage** counts untraced and over-cap mismatches on one line and lists missing or partial core notes after one 60-second retry for pending or unavailable pairs. Review both files before sharing and keep the security evidence private.

## Coverage and local testing

The inventory reads npm, pnpm, Yarn Classic and modern Yarn, and Bun text lockfiles. It can use a locally installed Bun to decode its older binary lockfile. The import graph follows common JS and TS imports, re-exports, workspace exports, and TS path aliases. Build-generated entry points, custom bundler aliases, computed imports, independent lock roots, and other languages may need manual inspection. The compatibility pass uses lock metadata and exact installed manifests where available. Remote registry metadata lookups are scoped to directly imported or advisory- or deprecation-matched packages and deduplicated by exact version.

Run `node --test` for helper tests. Set `SHIPFOUNDRY_AUDIT_URL` to a loopback origin for local service tests. That origin appears in the approval preview. [Evaluation and method](EVAL.md)
