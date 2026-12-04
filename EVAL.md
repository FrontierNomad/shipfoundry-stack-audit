# Stack audit evaluation

## Method

Seven Codex audits used one fixed revision of this skill, from before the compatibility evidence rule, against the production service. The four pinned codebases were three open-source apps and ShipFoundry's own repo. Each open-source checkout had two independent runs. ShipFoundry had one.

We scored the original reports against the pinned checkouts. A finding **held** when manual review confirmed the exact installed version and dependency binding, the affected code or tool path, and the upstream evidence for the claim. For adoption items, we read the full publisher release entry and checked that the cited line used the affected behavior.

We built a reference list of 17 must-fix items by hand for the three open-source apps, checking the locked versions, affected usages and upstream evidence. We kept the list and earlier audit reports out of the agents' inputs and used them only for scoring. A report received credit when it found the same mechanism and affected usage and cited an applicable fix or verified constraint.

## Aggregate results

| Section | Findings that held |
| --- | ---: |
| Fix now | 54 of 54 |
| Overdue upgrades | 49 of 49 |
| Worth adopting | 14 of 14 |
| Unsupported combinations, before the evidence rule | 89 of 149 |

The audits caught 15 of the 17 reference items. The two misses were advisories whose public records are no longer retrievable.

## Compatibility evidence

Early reports used lockfile range mismatches to claim compatibility problems without tracing them to the code or tool that used the dependency. The finalizer now requires an owning import, tool configuration or runtime pin that connects to the exact installed binding. It counts untraced and over-cap combinations under **Coverage**.

With the evidence rule live, two fresh audits held 25 of 25 and 41 of 41 findings overall. The first cap of 10 compatibility rows cut verified rows, so we raised it to 30.

## ShipFoundry's own audit

The audit flagged advisories affecting the MCP SDK and Sharp. We fixed both and shipped the fixes to production.

The audit matched the Trigger.dev 4.9.0 resume fix to the worker's `triggerAndWait` call. A later run ranked this item too low for the report, and we restored it after checking the source and the release notes. We did not measure the resume time in ShipFoundry. [Trigger.dev 4.9.0 release notes](https://trigger.dev/changelog/v4-9-0)

## Cost and limits

Budget about 15 to 25 minutes and 5 to 21 million input tokens per audit. Most input tokens were cached. The timings cover the agent run and exclude checkout setup and manual scoring.

This is a static audit. Generated entry points, custom aliases, computed imports and separate lockfile roots may need manual inspection. Release coverage depends on available upstream records and can be partial. The reference list measures recall against known findings, and the sample covers four codebases. Source review can establish that a change applies. Tests or staging measurements can confirm its effect.
