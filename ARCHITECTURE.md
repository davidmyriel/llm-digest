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
│  1. snapshot bucket (rollback point)                                │
│  2. agent-shell mounts bucket                                       │
│  3. fetch new feed items, dedupe vs. state.json                     │
│  4. headless Claude Code: /ingest-batch                             │
│  5. /lint-wiki                                                      │
│  6. if lint fails badly → skip flush, exit 1, notify                │
│  7. /compile-digest → wiki/digest/YYYY-MM-DD.md                     │
│  8. flush()                                                         │
│  9. presign digest URL → POST to notify.yml destinations            │
└──────────────────────────────────┬─────────────────────────────────┘
                                   │ flush()
                                   ▼
┌────────────────────────────────────────────────────────────────────┐
│  Tigris bucket: llm-digest                                          │
│  ─────────────────────────────────────────────────────────────────  │
│  ├── sources/                 (immutable raw fetched content)       │
│  ├── wiki/                    (LLM-maintained pages)                │
│  │   ├── concepts/                                                  │
│  │   ├── people/                                                    │
│  │   ├── papers/                                                    │
│  │   └── digest/              (one file per ingest run)             │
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

1. **Snapshot.** Before touching anything, snapshot the bucket. Named `pre-ingest-<timestamp>`. This is the rollback point.
2. **Mount.** `TigrisShell` mounts the bucket. From here on the agent sees a normal filesystem.
3. **Discover URLs.** Read `state.json` and `config/feeds.txt`. For each feed, fetch the RSS, dedupe against state. Append any URLs from `queue.txt` (then truncate the queue). Result: a list of new URLs to ingest tonight.
4. **Ingest.** Headless Claude Code runs the `/ingest-batch` slash command, passing the URL list. The agent fetches each article, drops cleaned markdown into `sources/`, and updates `wiki/` pages: creating new entity/concept pages, extending existing ones, surfacing contradictions.
5. **Lint.** `/lint-wiki` runs as a verification step. Returns a JSON report: broken links, orphan pages, schema violations, contradictions left unresolved.
6. **Decision.** If the lint report has any "critical" issues (defined in `CLAUDE.md`), the runner **skips `flush()`** and exits with an error. Because every write since the shell opened lives in agent-shell's in-memory cache, the Tigris bucket is unchanged — no explicit rollback primitive runs. The user gets notified that the run aborted before persisting. If lint is clean or only has warnings, proceed. (The pre-ingest snapshot still exists server-side and is retained as part of the daily snapshot history; see `AGENT_SHELL_FEATURES.md` Feature 3.)
7. **Compile digest.** `/compile-digest` produces `wiki/digest/YYYY-MM-DD.md` — a single page with: number of sources ingested, list of pages updated, contradictions surfaced, recommended reads, open questions.
8. **Update state.** Append ingested URLs to `state.json`.
9. **Flush.** Atomically commit all changes to the bucket.
10. **Deliver.** `presign` the digest file with a configurable expiry (default 30 days). POST the URL to each destination in `notify.yml` (Slack webhook, Discord, email via SMTP, etc.).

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
- **No multi-user write coordination.** v1 assumes one human writer. Multi-user shared-sources pattern is v2 and is described in `AGENT_SHELL_FEATURES.md` Feature 6.
- **No real-time anything.** Ingest is daily. Capture is up to a 24-hour delay unless the user runs the workflow manually.
