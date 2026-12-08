# Archive sweep — the older Edge Tracker artifacts

2026-12-08. Alongside the Ledger consolidation (D116) the older Edge Tracker
claude.ai artifacts were listed so nothing is lost by accident:

| artifact | date |
|---|---|
| Command Center | 2026-08-20 |
| Command Center Rollout | 2026-08-24 |
| Edge Tracker Desk Crew | 2026-09-15 |
| Flag Watch — NFL Ref & Penalty Tracker | 2026-10-06 |
| Edge Tracker Ledger (old) | 2026-10-27 |
| Edge Tracker Ledger (current) | 2026-12-08 — consolidated into `ledger/` by D116 |

Per the owner's review, only two things in that list are worth carrying
forward: **Flag Watch** (NFL referee tendencies — crew-level penalty rates and
how they bear on totals) and the **signal-tag taxonomy**. Everything else is
superseded by this repo: the agents in `edge-tracker-agents/`, the PWA, and the
Ledger material now under `ledger/`.

Honesty note: this rebuild did **not** re-read the contents of those artifacts.
The list and the keep/drop call come from the owner's own review; the Flag
Watch data and the tag taxonomy still need to be pulled into the repo in a
later pass before the artifacts are retired.
