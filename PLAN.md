# Implementation Plan for Claude Code

This is a sequenced plan for Claude Code to follow when building `llm-digest`. Read all of it before you start. Read [`ARCHITECTURE.md`](./ARCHITECTURE.md) and [`TIGRIS_FEATURES.md`](./TIGRIS_FEATURES.md) first; both inform decisions you'll make below.

## Project rule (do not violate)

> Don't pitch tools — including Tigris or any others — unless they solve a real problem. If a feature is just convenient, document it as convenient. If it's load-bearing, document it as load-bearing.

When in doubt, the simplest version that works is the right version. Don't add features the user didn't ask for.

## Definition of done

The build is done when:

1. A user with a Tigris account, an Anthropic API key, and a GitHub repo can fork this repo, set five secrets, edit `config/feeds.txt`, and the daily ingest runs successfully on schedule.
2. They receive a digest URL in their configured notification channel within 24 hours of setup.
3. A failed ingest (introduce a deliberate schema violation) aborts before the staging→live promote runs, leaves the Tigris bucket's live tree unchanged, and the user is notified.
4. `docs/01-quickstart.md` reads end-to-end without gaps and produces a working system in under 30 minutes.

## Sequenced steps

Work in this order. Each step has acceptance criteria. Do not move on until they are met.

### Step 1 — Read and understand

- Read `README.md`, `ARCHITECTURE.md`, `TIGRIS_FEATURES.md`, and `CLAUDE.md`.
- Skim the `@tigrisdata/storage` docs at https://www.npmjs.com/package/@tigrisdata/storage so you know the surface (`put`, `get`, `list`, `remove`, `updateObject` for server-side rename, `createBucketSnapshot`, `createBucket` with `sourceBucketName` for fork, `getPresignedUrl`).
- Skim the Anthropic SDK docs and the Claude Code headless mode flag (`-p`) so you know how to invoke an agent non-interactively from a script.

**Acceptance:** you can answer, in two sentences, what makes Tigris (over generic S3) earn its place for this project and which feature in `TIGRIS_FEATURES.md` is load-bearing.

### Step 2 — Initialize the Node project

Add a `package.json` at the root. Use TypeScript with **ESM** (`"type": "module"`) targeting Node 20 LTS. Dependencies to start:

- `@tigrisdata/storage` (the Tigris S3 SDK; module-level functions configured via `TigrisStorageConfig` or env)
- `@anthropic-ai/claude-code` — chosen over `@anthropic-ai/sdk` because Step 6 spawns Claude Code in `-p` (headless) mode so the same `.claude/commands/*.md` slash commands run identically locally and in CI. The raw SDK can't satisfy that parity requirement on its own.
- `rss-parser` for feed parsing
- Built-in `fetch` (Node 20+; no `node-fetch` needed)
- `zod` for schema validation of `state.json`, `notify.yml`, etc.
- Dev: `tsx` (run TS directly, no build step), `@types/node`, `vitest`

**No build step.** These are CI scripts, not a published package. `npm run start <command>` is routed through `tsx` (e.g., `tsx scripts/cli.ts <command>`). This avoids the `dist/` shuffle without losing type-checking — `vitest` and `tsc --noEmit` cover correctness.

**Acceptance:** `npm install` succeeds.

### Step 3 — `scripts/lib/storage.ts`

A thin wrapper over `@tigrisdata/storage` that owns the staging-then-promote pattern (see `TIGRIS_FEATURES.md` Feature 1) and exposes the Tigris primitives we use. Provides:

- `withStagingPromote(fn, opts?)` — generates a `runId`, gives `fn` a `stage(path, body)` writer that puts to `staging/<runId>/<path>`. On `fn` returning successfully, server-side renames every staged object into its live location (`<path>` under `wiki/`/`sources/` etc.) via `updateObject(path, { key })`. On `fn` throwing, does nothing — the staging prefix is left as garbage for the next run's `gcStagingPrefixes` to clean up. The throw-skips-promote behavior IS the same-run rollback mechanism; ingest.ts (Step 7) throws on critical lint failure.
- `snapshot(bucketName, name, opts?)` — wraps `createBucketSnapshot`, returns the `snapshotVersion`.
- `fork(srcBucket, dstBucket, opts?)` — wraps `createBucket(dstBucket, { sourceBucketName: srcBucket, sourceBucketSnapshot: opts.snapshotVersion? })`. Used by the manual recovery path in `docs/06-snapshot-and-rollback.md`.
- `presign(path, expiresSec, opts?)` — wraps `getPresignedUrl`, returns the URL string.
- `gcStagingPrefixes(opts?)` — `list()` under `staging/`, filter by S3 `LastModified < now - olderThanSec` (default 86400 = 24h), batch-delete. Returns `{ deleted: string[] }`. The cron's first action; cleans up orphans from prior failed runs. Uses `LastModified` (not parsed `runId` timestamps) so it stays ignorant of the `runId` format.
- `AgentError` and `StorageError` — the consistent error types calling code uses to distinguish "Claude Code failed" from "Tigris failed."

All functions accept an optional `config?: TigrisStorageConfig` for tests; in production, the SDK reads creds from env (`TIGRIS_STORAGE_ACCESS_KEY_ID`, `TIGRIS_STORAGE_SECRET_ACCESS_KEY`, `TIGRIS_STORAGE_BUCKET`).

There is no `restore` helper. The same-run rollback mechanism is "throw out of `withStagingPromote` → never promote → live tree unchanged." Manual recovery from a daily snapshot uses `fork(srcBucket, recoveredName, { snapshotVersion })` and is documented in `docs/06-snapshot-and-rollback.md`.

**Acceptance:** unit tests for each helper, mocked against a fake SDK module (vitest's `vi.mock`). Real integration is tested in Step 9.

### Step 4 — `scripts/lib/state.ts`

Reads and writes `state.json` in the bucket via `@tigrisdata/storage` (`get` + `put` directly to the live `state.json` key — `state.json` is metadata, not user-visible content, so it bypasses staging and is written directly). Schema (validated with `zod`):

```ts
{
  ingestedUrls: string[],            // already-seen URLs (truncate to last MAX_INGESTED_URLS = 10,000)
  lastRunAt: string,                 // ISO timestamp
  lastRunStatus: "ok" | "rolled_back" | "failed",
  snapshots: { name: string, createdAt: string }[],   // daily history; pruned by snapshot-rotate
}
```

Provides:
- `read(opts?)` — fetches `state.json` via `get(STATE_PATH, "string", { config })`. Returns `INITIAL_STATE` when absent (first run); throws `StorageError` on unreadable / malformed-JSON / schema-violation rather than silently falling back.
- `write(state, opts?)` — schema-validates, then puts via `put(STATE_PATH, JSON.stringify(state, null, 2), { config })`. Direct write — `state.json` is not staged.
- `dedupe(state, candidateUrls) -> newUrls` — pure function, unchanged from the prior implementation.

State writes happen AFTER `withStagingPromote` succeeds in Step 7 — if the promote step fails, state isn't updated, so `state.lastRunStatus` on the bucket only ever reads "ok" (failed/aborted runs leave state untouched, just like the live tree).

**Acceptance:** unit tests with mocked SDK module; round-trip read/write works.

### Step 5 — `scripts/lib/feeds.ts`

Reads `config/feeds.txt`, fetches each feed via `rss-parser`, returns a flat list of `{ url, title, publishedAt }`. Handles transient HTTP errors (retry with backoff, skip after N failures, log the skip).

**Acceptance:** given a fixture `feeds.txt` pointing at a known RSS URL, returns the expected items.

### Step 6 — `scripts/lib/agent.ts`

Wraps the Claude Code headless invocation. Provides `runSlashCommand(name, args)` that:

1. Spawns Claude Code in `-p` mode with `cwd` set to `args.cwd` (the local working directory Step 7 sets up at `./working/` — Claude Code runs as a child process and reads/writes the OS filesystem, not the bucket directly; see `scripts/experiments/step6-fs-isolation.ts`).
2. Passes the slash command and any remaining arguments.
3. Streams stdout/stderr; collects them.
4. Returns `{ exitCode, stdout, stderr }`.

The function is what `daily-ingest.yml` will call (via Step 7's `ingest.ts`). Time-budget per slash command is configurable; default 10 minutes.

**Acceptance:** in dry-run mode (no real API key), the function returns a stubbed success.

### Step 7 — `scripts/ingest.ts` (the main job)

This is the script GitHub Actions runs. End-to-end:

1. Load `config/notify.yml`.
2. `gcStagingPrefixes()` — clean up orphans from any prior failed runs (LastModified > 24h).
3. `snapshot(BUCKET, "pre-promote-<runId>")` — daily history (Feature 2 in `TIGRIS_FEATURES.md`).
4. Build `candidateUrls`: `feeds.fetchAll("config/feeds.txt")` (local repo file) + read `staging-or-live` `queue.txt` from the bucket via `get("queue.txt", "string")`. Concat.
5. Read `state.json` via `state.read()` → `state.dedupe(candidateUrls)` → `newUrls`.
6. If `newUrls` is empty, log and exit 0 cleanly (no-op day).
7. Set up the local working directory: `./working/`. Download `wiki/` and `sources/` from the bucket (via `list("wiki/")` + `get(path, "stream")` per object) into `./working/wiki/` and `./working/sources/`. This is the OS filesystem path Claude Code will read and write — required because `@anthropic-ai/claude-code` runs as a child process and cannot share the SDK's in-process state. (See `scripts/experiments/step6-fs-isolation.ts` for the verification of this constraint.)
8. Inside `withStagingPromote(async ({ stage }) => { ... })`:
   - Run `agent.runSlashCommand("ingest-batch", { urls: newUrls, cwd: "./working" })`.
   - Run `agent.runSlashCommand("lint-wiki", { cwd: "./working" })` → parse JSON report.
   - If report has any `critical` issues:
     - Log the lint report to stdout (captured by GitHub Actions).
     - Notify user: include the lint report and the run URL.
     - **Throw `RunAbortedError`.** `withStagingPromote` catches the throw and skips the promote step — the staging prefix is orphaned, the live tree (`wiki/`, `sources/`) is unchanged. Next run's `gcStagingPrefixes` cleans up the staging prefix.
     - Exit 1.
   - Run `agent.runSlashCommand("compile-digest", { cwd: "./working" })` → produces `./working/wiki/digest/YYYY-MM-DD.md`.
   - Walk `./working/`: for every file that's new or modified vs what we downloaded in step 7, call `stage(<relative path>, <body>)`. The `stage` writer puts to `staging/<runId>/<relative path>`.
9. After `withStagingPromote` resolves successfully (the server-side promote has run; live tree now reflects this run's writes):
   - Update `state.ingestedUrls` (append `newUrls`, truncate to `MAX_INGESTED_URLS`), `state.lastRunAt`, `state.snapshots`. Write via `state.write()`.
   - `presign("wiki/digest/YYYY-MM-DD.md", 30 * 86400)` → `digestUrl`.
   - POST `digestUrl` to the Slack webhook in `notify.yml`. (v1 ships Slack-only; the `notify.yml` schema is multi-channel for v2 but `share.ts` only implements the Slack path. Other channels in the schema are read but not delivered to in v1.)
10. Exit 0.

Consequence of step 8's throw-aborts-promote: a failed/aborted run leaves no trace in the live tree and no state update. `state.lastRunStatus` only ever persists as "ok" — failed runs are visible in GitHub Actions logs and notifications, not in state. (Step 4's schema retains the field for future use; consider simplifying once Step 11 verification confirms this assumption holds.)

**Acceptance:** end-to-end run against a test bucket with one fixture feed produces a digest URL and updates state correctly. Failure path: deliberately injecting a critical lint issue causes the run to abort (no promote, live tree unchanged, staging prefix orphaned) and notify.

### Step 8 — Slash commands (`.claude/commands/*.md`)

Fill in the bodies of each command file. They should be self-contained — Claude Code will load only that command when invoked. The schema (`CLAUDE.md`) defines what the agent must do; the slash command is the trigger.

**`ingest-batch.md`:** for each URL, fetch it (the agent has `WebFetch`), save cleaned markdown to `sources/articles/`, identify entities, update or create wiki pages, surface contradictions. Stop at the first hard failure but continue past soft failures (a single article failing is not a critical error).

**`ingest-url.md`:** thin wrapper around `ingest-batch` for a single URL.

**`process-inbox.md`:** walk `inbox/`, classify each file, integrate, delete the inbox file. See `CLAUDE.md` for classification rules.

**`lint-wiki.md`:** check broken `[[wiki-links]]`, orphan pages, schema violations, unresolved contradictions. Emit a JSON report. **Do not modify any files.** This is a verification step.

**`compile-digest.md`:** produce today's digest page. Sections: summary, sources ingested, pages updated, contradictions surfaced, recommended reads, open questions. The agent reads recent commits to the wiki via the file listing, not via a separate diff system.

**`share-digest.md`:** given a date, return the presigned URL for that digest. (For interactive use; the cron does this directly via `share.ts`.)

**`snapshot-rotate.md`:** delete snapshots older than 30 days, except keep the last day-of-week for the past 90 days, except keep the last day-of-month forever. Records the policy in `state.json`.

**Acceptance:** each command runs against a test wiki and produces the expected effect. Lint is the most critical to test thoroughly.

### Step 9 — Workflows

Two workflows in `.github/workflows/`. There is no build step; the workflow runs `npm ci && npm run start <command>` (which is `tsx`-routed).

**`daily-ingest.yml`** — schedule: `cron: '0 7 * * *'` (07:00 UTC daily) plus `workflow_dispatch` for manual trigger. Steps: checkout, set up Node 20, `npm ci`, run `npm run start ingest`. Secrets used: `ANTHROPIC_API_KEY`, `TIGRIS_STORAGE_ACCESS_KEY_ID`, `TIGRIS_STORAGE_SECRET_ACCESS_KEY`, `TIGRIS_STORAGE_BUCKET`, `SLACK_WEBHOOK_URL` (v1 ships Slack-only).

**`weekly-digest.yml`** — schedule: `cron: '0 8 * * 1'` (Monday 08:00 UTC). Runs `npm run start weekly-digest`, which compiles a roll-up of the last 7 daily digests and posts a single weekly URL via Slack.

`schema-experiment.yml` is **deferred to v2.** Per `TIGRIS_FEATURES.md` Feature 3 it only earns its place once the wiki is large enough that copying hurts; that's not v1.

**Acceptance:** both workflows can be triggered manually; the daily one passes against a test bucket without errors.

### Step 10 — Documentation

Fill in `docs/`:

- **`01-quickstart.md`** — fork the repo, create a Tigris bucket, set five secrets, edit `feeds.txt`, push, watch it run. Should take under 30 minutes for someone who has a Tigris and Anthropic account already.
- **`02-tigris-setup.md`** — creating the bucket, getting access keys, what permissions are needed.
- **`03-github-secrets.md`** — the five secrets and where to put them.
- **`04-customizing-schema.md`** — how to edit `CLAUDE.md` for your domain. Examples for "vector search news," "ML research papers," "personal reading log."
- **`05-adding-feeds.md`** — finding RSS URLs, what to do when a site doesn't offer one (don't recommend scraping; recommend Kill the Newsletter or similar).
- **`06-snapshot-and-rollback.md`** — how same-run rollback works (skip-flush, no primitive needed), manual recovery from a daily snapshot via `fork --snapshot <version>`, how to prune the snapshot history.
- **`07-sharing-digests.md`** — how presigned URLs work, expiry behavior, security caveats (anyone with the URL can read the file until expiry).

(`08-schema-experiments.md` is deferred to v2 along with the `schema-experiment.yml` workflow.)

**Acceptance:** a reader who follows `01-quickstart.md` end-to-end has a working system. Each doc cross-links to the others where relevant.

### Step 11 — Verification

Before declaring done:

- Run the full daily-ingest workflow against a test bucket. Check that the digest is delivered, state is updated, no orphan files in the bucket.
- Trigger a deliberate failure (e.g., introduce a `CLAUDE.md` rule violation in the test ingest) and verify the run aborts cleanly (lint report logged, notification sent, no `flush()`, bucket unchanged compared to before the run).
- Read `01-quickstart.md` from a fresh checkout perspective. If you can't tell whether step 4 happens before or after step 5, fix the doc.

**Acceptance:** all three checks pass. Then update this `PLAN.md` with a "Status: complete" line at the top and commit.

## Boundaries — do not do these

These are explicitly out of scope for v1. If a user asks for them, point them at the appropriate v2 issue rather than building.

- A web UI for browsing the wiki. Obsidian + a sync tool covers this.
- Multi-user write coordination. v1 is single-writer.
- Vector search / embeddings. Not part of this pattern.
- A custom auth system for the digest URLs. Presigned URLs with expiry are sufficient for personal use.
- Real-time ingest. Daily cron + `queue.txt` is enough.
- Email / Slack inbound parsing. Out of scope; users can manually drop into `queue.txt`.

## Honesty checks while building

When you're tempted to add a Tigris-specific code path, ask:

- Could plain `put`/`get` against any S3-compatible store do this? If yes, prefer the S3-compatible path (we keep portability cheap).
- Is this protecting against a real failure mode that has happened or is likely to happen? If no, skip it.
- Will the user notice if this feature is missing? If no, skip it.

When in doubt, the README and `TIGRIS_FEATURES.md` are the source of truth for what's load-bearing. Keep them honest as you go.
