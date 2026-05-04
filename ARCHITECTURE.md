# Architecture

## The picture

```
┌────────────────────────────────────────────────────────────────────┐
│  GitHub repo: llm-digest                                            │
│  ─────────────────────────────────────────────────────────────────  │
│  • CLAUDE.md                  (the wiki schema — humans own this)   │
│  • config/feeds.txt           (RSS sources)                         │
│  • config/notify.yml          (where to deliver digests)            │
│  • .claude/commands/*.md      (slash commands, shared local + CI)   │
│  • .github/workflows/*.yml    (cron triggers)                       │
│  • scripts/*.ts               (ingest, digest, lint, share, fork)   │
└──────────────────────────────────┬─────────────────────────────────┘
                                   │ on schedule, push
                                   ▼
┌────────────────────────────────────────────────────────────────────┐
│  GitHub Actions runner                                              │
│  ─────────────────────────────────────────────────────────────────  │
│  1. gcStagingPrefixes (clean orphans from prior failed runs)        │
│  2. snapshot bucket (daily history)                                 │
│  3. fetch new feed items, dedupe vs. state.json                     │
│  4. download wiki/ + sources/ → ./working/ (local OS dir)           │
│  5. headless Claude Code: /ingest-batch (cwd=./working)             │
│  6. /lint-wiki (cwd=./working) → JSON report                        │
│  7. if lint fails badly → exit 1, ./working dropped, live untouched │
│  8. /compile-digest → ./working/wiki/digest/YYYY-MM-DD.md           │
│  9. stage every changed file → bucket staging/<runId>/              │
│ 10. server-side promote staging/<runId>/* → live wiki/ + sources/   │
│ 11. update state.json; presign digest URL → POST to Slack           │
└──────────────────────────────────┬─────────────────────────────────┘
                                   │ Tigris S3 SDK (put / list /
                                   │ updateObject for promote / etc.)
                                   ▼
┌────────────────────────────────────────────────────────────────────┐
│  Tigris bucket: llm-digest                                          │
│  ─────────────────────────────────────────────────────────────────  │
│  ├── sources/                 (immutable raw fetched content)       │
│  ├── wiki/                    (LLM-maintained pages — live)         │
│  │   ├── concepts/                                                  │
│  │   ├── people/                                                    │
│  │   ├── papers/                                                    │
│  │   └── digest/              (one file per ingest run)             │
│  ├── staging/<runId>/         (per-run scratch; promoted on success,│
│  │                             garbage-collected on failure)        │
│  ├── inbox/                   (ad-hoc captures awaiting processing) │
│  ├── queue.txt                (URLs added between scheduled runs)   │
│  └── state.json               (which URLs have been ingested)       │
└──────────────────────────────────┬─────────────────────────────────┘
                                   │ rclone / aws s3 sync (read side)
                                   ▼
┌────────────────────────────────────────────────────────────────────┐
│  Your laptop                                                        │
│  ─────────────────────────────────────────────────────────────────  │
│  • Obsidian on synced folder                                        │
│  • Optional: Claude Code in same folder for interactive work        │
└────────────────────────────────────────────────────────────────────┘
```

## Data flow

There are three flows to understand. The system does the same thing every night; it just does it from a few entry points.

### 1. Scheduled ingest (the main loop)

Triggered by `daily-ingest.yml` on a cron. Every step happens inside the GitHub Actions runner.

1. **GC.** `gcStagingPrefixes` deletes any `staging/<runId>/` prefix in the bucket whose objects are older than 24h (S3 `LastModified` based). Cleans up orphans from prior failed runs.
2. **Snapshot.** Take a daily snapshot, named `pre-promote-<runId>`. This is the historical-recovery anchor (Feature 2 in `TIGRIS_FEATURES.md`); it's not the same-run rollback mechanism.
3. **Discover URLs.** Read `state.json` and `config/feeds.txt`. For each feed, fetch the RSS, dedupe against state. Append any URLs from `queue.txt` (then truncate the queue). Result: a list of new URLs to ingest tonight.
4. **Set up working dir.** Download `wiki/` and `sources/` from the bucket into a local OS directory (`./working/`). Required because Claude Code in `-p` mode is a child process that reads/writes the OS filesystem; the SDK runs in our process, separately. (See `scripts/experiments/step6-fs-isolation.ts` for the verification of this constraint.)
5. **Ingest.** Headless Claude Code runs the `/ingest-batch` slash command in `cwd=./working`, passing the URL list. The agent fetches each article, drops cleaned markdown into `./working/sources/`, and updates `./working/wiki/` pages: creating new entity/concept pages, extending existing ones, surfacing contradictions.
6. **Lint.** `/lint-wiki` runs in `cwd=./working` as a verification step. Returns a JSON report: broken links, orphan pages, schema violations, contradictions left unresolved.
7. **Decision.** If the lint report has any "critical" issues (defined in `CLAUDE.md`), the runner exits with an error — `./working/` is dropped, the staging prefix (if any partial writes were staged) is left as garbage for the next run's GC, and the live tree (`wiki/`, `sources/`) is unchanged. The user gets notified the run aborted. If lint is clean or only has warnings, proceed. (The `pre-promote-<runId>` snapshot still exists server-side as part of the daily history.)
8. **Compile digest.** `/compile-digest` produces `./working/wiki/digest/YYYY-MM-DD.md` — a single page with: number of sources ingested, list of pages updated, contradictions surfaced, recommended reads, open questions.
9. **Stage.** For every file in `./working/` that's new or modified vs what we downloaded, `put` it into `staging/<runId>/<relative path>`.
10. **Promote.** Server-side rename every staged object into its live location via `updateObject(stagedPath, { key: livePath })`. This is the atomic-ish commit point — at every moment before this step the live tree was untouched; once it completes, the live tree reflects the run.
11. **Update state.** Append ingested URLs to `state.json` and write directly (state.json bypasses staging — it's metadata, not user-visible content).
12. **Deliver.** `getPresignedUrl` for the digest file with a configurable expiry (default 30 days). POST the URL to the Slack webhook in `notify.yml`. (v1 ships Slack-only; the schema is multi-channel for v2.)

### 2. Ad-hoc capture

Between scheduled runs, the user can drop URLs into the queue without waiting for the next cron:

- An iOS Shortcut or Chrome bookmarklet POSTs the URL to a tiny webhook endpoint (e.g., a Cloudflare Worker), which appends to `queue.txt` in the bucket.
- Or the user edits `queue.txt` in the Tigris web UI directly.
- The next scheduled run picks up everything in the queue alongside that day's RSS items.

The webhook is optional. v1 ships without it; the user can add it once they want phone-friendly capture.

### 3. Schema experiment (manual)

Triggered by `schema-experiment.yml` via `workflow_dispatch`. The user specifies the change they want to try.

1. **Fork the bucket** to `llm-digest-experiment-<name>`. Instant CoW; no data is copied.
2. **Override `CLAUDE.md`** in the experimental fork (or override the model used).
3. **Recompile** the wiki against the existing sources, producing a parallel artifact.
4. **Diff report.** Compare the experimental wiki against the production wiki: pages added, pages renamed, claims that changed, schema differences.
5. **The user decides.** If they like it, they promote (re-fork in the other direction, or re-point production at the experimental bucket). If not, delete the fork.

This workflow only makes sense if your wiki is large enough that copying hurts. For a small text-only wiki, you can do the same experiment with a `git` branch.

## The slash commands

Slash commands live in `.claude/commands/` so they're identical between local interactive sessions and CI runs.

| Command | Purpose |
|---|---|
| `/ingest-url <url>` | Ingest a single URL on demand. |
| `/ingest-batch <urls...>` | Ingest a list — what the cron uses. |
| `/process-inbox` | Walk `inbox/`, classify each note, integrate into wiki, empty the inbox. |
| `/lint-wiki` | Verify wiki health; emit JSON report; never modifies. |
| `/compile-digest` | Produce today's digest page from the day's ingest log. |
| `/share-digest <date>` | Generate a presigned URL for a specific digest and POST to notify destinations. |
| `/snapshot-rotate` | Housekeeping: keep the last N snapshots, delete older ones. |

## Schema (CLAUDE.md)

The schema file is the single most important artifact in the project. It defines page types, naming conventions, required sections, cross-reference style, conflict-handling rules, and what "critical" means for the linter. See [`CLAUDE.md`](./CLAUDE.md) for the v1 schema and how to customize it.

## What the user sees

Three surfaces, one of which (Obsidian) is what they use day-to-day:

- **Daily**: a digest URL arrives in their preferred channel (Slack, email). One click to read; one click to open the linked Obsidian pages.
- **Weekly**: open Obsidian, browse the graph, occasionally edit the schema or add feeds.
- **Quarterly**: review the GitHub repo, look at action run history, prune the snapshot history with `/snapshot-rotate`.

There is intentionally no custom UI. Building one is in scope for v3 if a clear user need surfaces; until then, "the wiki is the UI" is honest about how minimal the system needs to be.

## What the system does *not* do

A short list, kept here so future contributors don't drift in:

- **No vector search.** Retrieval happens via index + cross-references, not embeddings. If you find yourself wanting embeddings, you have probably outgrown the wiki pattern; revisit the architecture.
- **No web UI.** The digest is a markdown file accessible via presigned URL, viewed in a browser as raw markdown or via your platform's preview.
- **No multi-user write coordination.** v1 assumes one human writer. Multi-user shared-sources is v2 work — at minimum it requires a second `staging/` namespace per writer and conflict resolution at promote time.
- **No real-time anything.** Ingest is daily. Capture is up to a 24-hour delay unless the user runs the workflow manually.
