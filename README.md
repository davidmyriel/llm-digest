# llm-digest

A variant of Karpathy's [LLM Wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f) pattern, designed to run unattended.

A scheduled GitHub Action ingests new sources every night, updates a markdown wiki stored in [Tigris](https://www.tigrisdata.com), and produces a daily **digest** — a single shareable page summarizing what changed and what to read first. The digest gets a presigned URL you can read in your browser, share with a colleague, or email yourself.

## Project rule

> Don't pitch tools — including Tigris or anything else — unless they solve a real problem the user is hitting. If a feature is just "convenient," say so. If it's load-bearing, say so. No marketing.

This rule is enforced everywhere in the project, especially in [`TIGRIS_FEATURES.md`](./TIGRIS_FEATURES.md), which lists each Tigris feature used and the actual problem it solves.

## What's different from a vanilla LLM Wiki

| Concern | Vanilla LLM Wiki | llm-digest |
|---|---|---|
| Where the wiki lives | Local folder + `git` | Tigris bucket, accessible from any agent runner |
| When ingest happens | Manually, when you remember | Automatically, on a daily cron |
| What you read in the morning | Whatever you skim | A purpose-built digest page with diff + recommendations |
| Mid-run failure | Partial state on disk | No state change — staging prefix dropped, live tree untouched |
| Risky schema changes | Edit and pray | Fork the bucket, experiment in isolation, promote when ready (v2) |
| Sharing a page | Copy-paste markdown | One-line presigned URL with expiry |

Rows 1–2 are about scheduling and durable storage. Rows 4–6 are where Tigris-specific features (snapshots, CoW fork, presigned URLs) plus our own staging-then-promote pattern earn their place — see [`TIGRIS_FEATURES.md`](./TIGRIS_FEATURES.md).

## Stack

- **Tigris** — object storage for the wiki, sources, and digests. We use Tigris's S3-compatible API for bulk operations (`put`/`get`/`list`/`updateObject` for server-side rename) plus three Tigris-specific features: snapshots, copy-on-write forks, and presigned URLs. Justification per feature is in `TIGRIS_FEATURES.md`.
- **`@tigrisdata/storage`** — the Tigris S3 SDK. Module-level functions (`put`, `get`, `createBucketSnapshot`, `getPresignedUrl`, etc.) configured via env or per-call.
- **Staging-then-promote** — our pattern, ~30 lines in `scripts/lib/storage.ts`, layered on the SDK. The load-bearing mechanism for unattended-run rollback.
- **GitHub Actions** — scheduler. Free for public repos, ~$0/month for private at this volume.
- **Claude Code (headless, `-p`)** — the agent that ingests and curates. Runs the same slash commands locally and in CI; reads/writes a local working directory because it's a child process.
- **Obsidian** (optional, on the read side) — points at a folder synced from the bucket via `rclone` or `aws s3 sync`.

## Where to start

If you're Claude Code, building this for the first time, read [`PLAN.md`](./PLAN.md) end to end. It's a sequenced implementation plan.

If you're a human evaluating the project, read [`ARCHITECTURE.md`](./ARCHITECTURE.md) for the conceptual picture, then [`TIGRIS_FEATURES.md`](./TIGRIS_FEATURES.md) for honesty about what each tool is doing.

If you're a human about to deploy this, read `docs/01-quickstart.md` after Claude Code finishes building.

## Status

This is a planning skeleton. The implementation files (scripts, slash command bodies, workflow YAML) are stubbed and should be filled in by Claude Code following `PLAN.md`. The schema (`CLAUDE.md`) and the architectural intent (`ARCHITECTURE.md`, `TIGRIS_FEATURES.md`) are complete enough to guide the build.
