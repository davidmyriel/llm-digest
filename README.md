# llm-digest

A variant of Karpathy's [LLM Wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) pattern, designed to run unattended.

A scheduled GitHub Action ingests new sources every night, updates a markdown wiki stored in [Tigris](https://www.tigrisdata.com), and produces a daily **digest** — a single shareable page summarizing what changed and what to read first. The digest gets a presigned URL you can read in your browser, share with a colleague, or email yourself.

## Project rule

> Don't pitch tools — including Tigris, agent-shell, or anything else — unless they solve a real problem the user is hitting. If a feature is just "convenient," say so. If it's load-bearing, say so. No marketing.

This rule is enforced everywhere in the project, especially in [`AGENT_SHELL_FEATURES.md`](./AGENT_SHELL_FEATURES.md), which lists each agent-shell feature used and the actual problem it solves.

## What's different from a vanilla LLM Wiki

| Concern | Vanilla LLM Wiki | llm-digest |
|---|---|---|
| Where the wiki lives | Local folder + `git` | Tigris bucket, accessible from any agent runner |
| When ingest happens | Manually, when you remember | Automatically, on a daily cron |
| What you read in the morning | Whatever you skim | A purpose-built digest page with diff + recommendations |
| Mid-run failure | Partial state on disk | No state change — atomic flush |
| Risky schema changes | Edit and pray | Fork the bucket, experiment in isolation, promote when ready |
| Sharing a page | Copy-paste markdown | One-line presigned URL with expiry |

The first two rows are about scheduling and durable storage. The last four are where agent-shell specifically earns its place — see [`AGENT_SHELL_FEATURES.md`](./AGENT_SHELL_FEATURES.md).

## Stack

- **Tigris** — object storage for the wiki, sources, and digests.
- **agent-shell** (`@tigrisdata/agent-shell`) — bash environment with the bucket mounted, providing atomic flush, snapshot, fork, and presign as one-liners. The justification for each is in `AGENT_SHELL_FEATURES.md`.
- **GitHub Actions** — scheduler. Free for public repos, ~$0/month for private at this volume.
- **Claude Code (headless, `-p`)** — the agent that ingests and curates. Runs the same slash commands locally and in CI.
- **Obsidian** (optional, on the read side) — points at a folder synced from the bucket via `rclone` or `aws s3 sync`.

## Where to start

If you're Claude Code, building this for the first time, read [`PLAN.md`](./PLAN.md) end to end. It's a sequenced implementation plan.

If you're a human evaluating the project, read [`ARCHITECTURE.md`](./ARCHITECTURE.md) for the conceptual picture, then [`AGENT_SHELL_FEATURES.md`](./AGENT_SHELL_FEATURES.md) for honesty about what each tool is doing.

If you're a human about to deploy this, read `docs/01-quickstart.md` after Claude Code finishes building.

## Status

This is a planning skeleton. The implementation files (scripts, slash command bodies, workflow YAML) are stubbed and should be filled in by Claude Code following `PLAN.md`. The schema (`CLAUDE.md`) and the architectural intent (`ARCHITECTURE.md`, `AGENT_SHELL_FEATURES.md`) are complete enough to guide the build.
