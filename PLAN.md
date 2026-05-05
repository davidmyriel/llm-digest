# Implementation Plan for Claude Code

**Status: complete** — all 12 steps implemented and live-verified against a real Tigris bucket on 2026-05-05. See commit `b35badb` for the live-validation findings (Readability extraction in `fetch_url`, `onIteration` observability in `runAgent`, `byte-equal-after-throw.ts` verifier) and the run logs that proved each Step 12 acceptance check.

This is a sequenced plan for Claude Code to follow when building `llm-digest`. Read all of it before you start. Read [`ARCHITECTURE.md`](./ARCHITECTURE.md) and [`TIGRIS_FEATURES.md`](./TIGRIS_FEATURES.md) first; both inform decisions you'll make below.

## What this project is

`llm-digest` is a reference implementation. The audience is developers evaluating the Tigris stack — they want to see what `@tigrisdata/storage`, `@tigrisdata/agent-shell`, and the LLM-wiki pattern look like when composed cleanly into a working system. It is *not* aimed at being the minimum-viable overnight researcher; the minimum-viable version doesn't need any of the three pieces and would be a less interesting artifact.

The project rule still applies — every feature must do real work — but "real work" here is measured against the goal of demonstrating the stack. A primitive earns its place by being load-bearing for the demonstration, not by being load-bearing for a one-person reading habit.

## Project rule (do not violate)

> Don't pitch tools — including Tigris or any others — unless they solve a real problem. If a feature is just convenient, document it as convenient. If it's load-bearing, document it as load-bearing.

When in doubt, the simplest version that works is the right version. Don't add features that don't show off something specific about the three pieces in the stack.

## The three load-bearing pieces

This entire project exists to show what these compose into. Every architectural choice serves this goal.

1. **Tigris** — the durable shared store. Bucket, snapshots, presigned URLs.
2. **`@tigrisdata/agent-shell`** — JS-virtual filesystem layer that buffers writes and flushes atomically to the bucket on success. The rollback mechanism is structural: throw out of the agent loop → never flush → live tree untouched. No staging prefixes, no server-side renames, no garbage collection in user code.
3. **LLM-wiki pattern** — Karpathy's compile-time-not-query-time wiki. The `CLAUDE.md` schema is the system prompt; cross-linked entity/concept/source pages are the output.

The agent runner is `@anthropic-ai/sdk` directly with a custom agent loop. **Not** `@anthropic-ai/claude-code`. This is a deliberate change from the previous plan: Claude Code runs as a subprocess and writes to the OS filesystem, which agent-shell's JS-virtual layer cannot see. The SDK runs in-process, so tool implementations can route every write through agent-shell and the atomic-flush guarantee actually holds.

## Definition of done

The build is done when:

1. A reader can clone the repo, set five secrets, edit `config/feeds.txt`, and the daily ingest runs successfully on a Tigris bucket.
2. They receive a digest URL in Slack within 24 hours of setup.
3. A failed ingest (introduce a deliberate schema violation in a tool's preconditions) throws out of the agent loop, never calls `flush()`, leaves the bucket's live tree byte-for-byte unchanged, and notifies.
4. `docs/01-quickstart.md` reads end-to-end without gaps.
5. The README, ARCHITECTURE, and TIGRIS_FEATURES documents are honest about what each piece is doing — no marketing language, no hidden complexity.

## Sequenced steps

Work in this order. Each step has acceptance criteria. Do not move on until they are met.

### Step 1 — Read and understand

- Read `README.md`, `ARCHITECTURE.md`, `TIGRIS_FEATURES.md`, and `CLAUDE.md`.
- Skim `@tigrisdata/storage` docs at https://www.npmjs.com/package/@tigrisdata/storage — you'll use `createBucketSnapshot`, `createBucket` (with `sourceBucketName`), `getPresignedUrl`, and basic `put`/`get`/`list`.
- Skim `@tigrisdata/agent-shell` docs — you need to understand how it mounts a bucket as a virtual FS, what its write API looks like, and what `flush()` does and doesn't guarantee. Specifically verify: do writes go to a JS-side buffer, and does `flush()` push them to Tigris in one atomic operation? Confirm the failure mode: what happens if the process exits or throws before `flush()`?
- Skim the Anthropic SDK docs for the messages API with tool use. You're building a loop: send messages, receive `tool_use` blocks, execute tool implementations, send `tool_result`, repeat until `end_turn`.

**Acceptance:** you can answer in three sentences (a) what agent-shell guarantees that vanilla SDK calls don't, (b) which Tigris primitives we use beyond plain S3, and (c) why we cannot use `@anthropic-ai/claude-code` as the runner.

### Step 2 — Initialize the Node project

Add a `package.json` at the root. TypeScript with **ESM** (`"type": "module"`), Node 20 LTS. Dependencies:

- `@tigrisdata/storage` — for snapshots, presigned URLs, fork, and any direct put/get/list outside the agent's wiki writes
- `@tigrisdata/agent-shell` — for the mounted FS that the agent's tool implementations write through
- `@anthropic-ai/sdk` — the messages API; this is what the custom agent loop calls
- `rss-parser` — feed parsing
- Built-in `fetch` (Node 20+)
- `zod` — schema validation for `state.json`, `notify.yml`, tool inputs
- Dev: `tsx`, `@types/node`, `vitest`

**No build step.** `npm run start <command>` is `tsx`-routed (`tsx scripts/cli.ts <command>`). Type-checking runs separately via `tsc --noEmit`.

**Acceptance:** `npm install` succeeds. `tsc --noEmit` passes against an empty `scripts/cli.ts`.

### Step 3 — `scripts/lib/storage.ts`

A thin wrapper around `@tigrisdata/storage` for the operations that happen *outside* the agent loop — i.e., before the agent runs (snapshot) and after it finishes (presign). The agent itself writes through agent-shell, not through this module.

Provides:

- `snapshot(bucketName, name, opts?)` — wraps `createBucketSnapshot`, returns `{ snapshotVersion }`.
- `presign(path, expiresSec, opts?)` — wraps `getPresignedUrl`, returns the URL string.
- `fork(srcBucket, dstBucket, opts?)` — wraps `createBucket(dstBucket, { sourceBucketName: srcBucket, sourceBucketSnapshot: opts?.snapshotVersion })`. Used by manual recovery in `docs/06-snapshot-and-rollback.md`.
- `StorageError` — error type for distinguishing "Tigris failed" from other failures.

Notably **absent**: any `withStagingPromote`, `gcStagingPrefixes`, or staged-write helpers. agent-shell's atomic flush replaces the staging-then-promote pattern entirely.

All functions accept an optional `config?: TigrisStorageConfig` for tests; in production, env vars supply credentials.

**Acceptance:** unit tests for each helper, mocked against a fake SDK module. Real integration is tested in Step 11.

### Step 4 — `scripts/lib/state.ts`

Reads and writes `state.json`. State lives in the bucket and bypasses agent-shell — it's metadata about the runner, not user-facing wiki content, and we want it written *only* on a successful run *after* `flush()` has succeeded.

Schema (validated with `zod`):

```ts
{
  ingestedUrls: string[],            // already-seen URLs (cap at MAX_INGESTED_URLS = 10000)
  lastRunAt: string,                 // ISO timestamp
  lastRunStatus: "ok" | "rolled_back" | "failed",
  snapshots: { name: string, createdAt: string }[],
}
```

Provides `read(opts?)`, `write(state, opts?)`, and `dedupe(state, candidateUrls) -> newUrls`. Direct `put`/`get` against `state.json` via `@tigrisdata/storage` — agent-shell is not involved.

State writes happen after `flush()` succeeds in Step 9. If the agent throws and the buffer is discarded, state is also untouched.

**Acceptance:** unit tests, round-trip read/write works against a mocked SDK.

### Step 5 — `scripts/lib/feeds.ts`

Reads `config/feeds.txt`, fetches each feed via `rss-parser`, returns `{ url, title, publishedAt }[]`. Retries with backoff, skips after N failures, logs skips.

**Acceptance:** given a fixture `feeds.txt` pointing at a known RSS URL, returns the expected items.

### Step 6 — `scripts/lib/shell.ts`

The agent-shell setup. This module owns:

- `mountWikiBucket(opts?)` — uses `@tigrisdata/agent-shell` to mount the Tigris bucket as a virtual filesystem. Returns a handle exposing the FS API the tool implementations will call (`readFile`, `writeFile`, `listDir`, `mkdir`, etc.) and the lifecycle methods (`flush`, `discard`).
- `withMountedBucket(fn)` — a scoped helper. Mounts the bucket, runs `fn(shell)`, calls `flush()` on clean return, calls `discard()` on throw, always cleans up. This is the atomic-rollback mechanism written down in one place.

Verify before relying on it: write a small experiment script (`scripts/experiments/shell-flush.ts`) that:

1. Mounts the bucket.
2. Writes a sentinel file via the shell API.
3. Throws.
4. Mounts again, lists `/`, asserts the sentinel is *not* present in the live bucket.

If that assertion fails, agent-shell's flush semantics don't match what we need and you must surface this as a blocker before continuing.

**Acceptance:** the experiment script passes. `withMountedBucket` is testable with a mock shell.

### Step 7 — `scripts/lib/tools.ts`

Tool definitions for the agent loop. Each tool is a plain object with `{ name, description, input_schema }` matching the Anthropic SDK's tool format, plus a corresponding implementation function that routes through the agent-shell handle.

The v1 tool set:

- `read_source(path)` — reads a file under `sources/` via shell.
- `write_source(path, content)` — writes a fetched-and-cleaned source under `sources/articles/` via shell. Validates the path stays inside `sources/`.
- `read_wiki_page(slug)` — reads a wiki page.
- `write_wiki_page(slug, frontmatter, body)` — writes a wiki page. Validates `frontmatter.type` against the schema in `CLAUDE.md`. Throws if `frontmatter` is malformed (this is what surfaces critical schema violations — the throw bubbles out of `withMountedBucket`, the buffer is discarded, the live tree is untouched).
- `list_wiki(prefix?)` — lists wiki pages, optionally filtered by directory.
- `fetch_url(url)` — fetches a URL, returns cleaned text. (No file write — that's `write_source`.)
- `save_digest(date, body)` — writes today's digest page to `wiki/digest/<date>.md` and returns `{ savedTo }`. Called once near the end of a run.

Tool implementations are *thin*. They translate tool calls into shell calls. The shell handles the buffering. The agent loop dispatches.

**Acceptance:** unit tests for each tool's input validation. Implementations are tested with a mocked shell handle.

### Step 8 — `scripts/lib/agent-loop.ts`

The SDK-direct agent loop. Replaces the headless-Claude-Code subprocess approach. Provides `runAgent({ shell, systemPrompt, userPrompt, tools })`:

1. Loads `CLAUDE.md` content (the wiki schema) as part of the system prompt.
2. Calls `client.messages.create({ model, system, messages, tools })`.
3. Inspects the response. If it has `tool_use` blocks, dispatches each to the corresponding tool implementation (with the shell handle in scope), collects `tool_result` blocks, appends to messages, loops.
4. Stops when the response has `stop_reason: "end_turn"` or hits a configurable iteration cap (default 50 iterations as a runaway-loop safety).
5. Returns `{ messages, stopReason, totalTokens }`.

The model is `claude-sonnet-4-6` (current best for this kind of structured tool-using work). Temperature 0. Max tokens per turn: 4096.

This module is the heart of the demo. Keep it short, well-commented, and obviously correct. It should read like a textbook agent loop — the demo value is in *how cleanly* this composes with agent-shell, not in any cleverness in the loop itself.

**Acceptance:** dry-run mode (with a recorded transcript instead of live API calls) returns deterministic output. A unit test verifies the loop terminates on `end_turn` and on the iteration cap.

### Step 9 — `scripts/ingest.ts` (the main job)

The script GitHub Actions runs. End-to-end:

1. Load `config/notify.yml`.
2. `state.read()` to get `ingestedUrls`.
3. `feeds.fetchAll(config/feeds.txt)` and read `queue.txt` from the bucket directly. Concat. `state.dedupe()` → `newUrls`. If empty, log and exit 0.
4. `snapshot(BUCKET, "pre-ingest-<runId>")` — daily history (Tigris-2 in `TIGRIS_FEATURES.md`).
5. Inside `withMountedBucket(async (shell) => { ... })`:
   - Build the user prompt: "Today's new URLs: [...]. Ingest each per the schema in CLAUDE.md. After ingesting, save a digest to `wiki/digest/<today>.md`."
   - Call `runAgent({ shell, systemPrompt, userPrompt, tools })`.
   - If the agent's last message has a `stop_reason` other than `end_turn`, throw.
   - Verify a digest file was written (shell.exists). If not, throw.
   - Return cleanly.
6. `withMountedBucket` calls `flush()` on clean return — the entire batch of writes is atomically promoted to the bucket. On any throw above, `discard()` is called instead and the live tree is unchanged.
7. After `flush()` succeeds:
   - `state.ingestedUrls = [...state.ingestedUrls, ...newUrls].slice(-MAX_INGESTED_URLS)`.
   - `state.lastRunAt = now`. `state.lastRunStatus = "ok"`. Append the snapshot record.
   - `state.write()`.
   - `presign("wiki/digest/<today>.md", 30 * 86400)` → `digestUrl`.
   - POST to Slack webhook.
8. Exit 0.

Failure path: any throw inside step 5's `withMountedBucket` skips flush. The shell discards its buffer, the bucket is untouched, the state isn't updated. The runner notifies via Slack with the run URL and exits 1.

**Acceptance:** end-to-end run against a test bucket with one fixture feed produces a digest URL and updates state correctly. Failure path: deliberately make `write_wiki_page` throw on a synthetic input, verify the bucket is byte-for-byte identical before and after the run (use `list()` + content hashes).

### Step 10 — Workflows

In `.github/workflows/`:

**`daily-ingest.yml`** — `cron: '0 7 * * *'` (07:00 UTC daily) plus `workflow_dispatch`. Steps: checkout, set up Node 20, `npm ci`, `npm run start ingest`. Secrets: `ANTHROPIC_API_KEY`, `TIGRIS_STORAGE_ACCESS_KEY_ID`, `TIGRIS_STORAGE_SECRET_ACCESS_KEY`, `TIGRIS_STORAGE_BUCKET`, `SLACK_WEBHOOK_URL`. `concurrency: ingest` to prevent overlap. `timeout-minutes: 30`.

**`weekly-digest.yml`** — `cron: '0 8 * * 1'` (Monday 08:00 UTC). Roll-up of the last seven daily digests, posted to Slack. Same secrets.

`schema-experiment.yml` is **deferred to v2** — it depends on the fork primitive and matters once your wiki is large enough that copying hurts. Documented as a future direction; not built in v1.

**Acceptance:** both workflows can be triggered manually; the daily one passes against a test bucket.

### Step 11 — Documentation

Fill in `docs/`:

- `01-quickstart.md` — clone, create bucket, set secrets, edit feeds, push, watch it run. Under 30 minutes for someone with a Tigris and Anthropic account.
- `02-tigris-setup.md` — bucket creation, access keys, permissions, regions.
- `03-github-secrets.md` — the five secrets and where to put them.
- `04-customizing-schema.md` — editing `CLAUDE.md` for your domain. Worked examples for vector search news, ML papers, personal reading log.
- `05-adding-feeds.md` — finding RSS URLs; what to do when a site doesn't offer one.
- `06-snapshot-and-rollback.md` — same-run rollback (agent-shell discard, no primitive needed beyond the throw); manual recovery from a daily snapshot via `fork(srcBucket, recoveredName, { snapshotVersion })`; pruning the snapshot history.
- `07-sharing-digests.md` — presigned URL behavior, expiry, security caveats.
- `08-anatomy-of-the-loop.md` — **new in this plan.** Walk a developer through `agent-loop.ts` and `shell.ts`: what the model sees, how tool dispatches translate to shell writes, where flush happens, what the failure path looks like in code. This is the document the audience actually reads — it's the demo, written down.

`09-schema-experiments.md` is deferred along with the workflow.

**Acceptance:** a reader who follows `01-quickstart.md` end-to-end has a working system. `08-anatomy-of-the-loop.md` reads as a clear walkthrough of what the three pieces are doing — that's the document the project rule cares about most.

### Step 12 — Verification

Before declaring done:

- Run the full daily-ingest workflow against a test bucket. Verify the digest is delivered, state is updated, the bucket has only `wiki/`, `sources/`, `state.json`, `queue.txt` (no orphan staging directories — there shouldn't be any in this design).
- Trigger a deliberate failure (force `write_wiki_page` to throw on a synthetic frontmatter violation). Verify: agent loop throws, `flush()` is never called, the bucket is byte-for-byte unchanged compared to before the run (use `list()` + per-object ETags). Notification fires.
- Read `01-quickstart.md` and `08-anatomy-of-the-loop.md` from a fresh-checkout perspective. If a reader can't tell what each of Tigris, agent-shell, and the wiki schema is doing, fix the docs.

**Acceptance:** all three checks pass. Update this `PLAN.md` with a "Status: complete" line at the top and commit.

## Boundaries — do not do these

Out of scope for v1:

- **`@anthropic-ai/claude-code` as the runner.** Resolved by Step 8 — the SDK is the runner. If you find yourself wanting Claude Code's slash command UX back, that's a sign the demo has drifted; the slash commands existed because the previous runner needed them, not because they're load-bearing for the wiki pattern.
- **Staging-then-promote in user code.** Resolved by Step 6 — agent-shell's flush replaces this entirely. If you find yourself adding a `staging/<runId>/` prefix anywhere, stop and re-read `TIGRIS_FEATURES.md`.
- **A web UI for browsing the wiki.** Obsidian + an S3FS mount covers this.
- **Multi-user write coordination.** v1 is single-writer.
- **Vector search / embeddings.** Not part of this pattern.
- **A custom auth system for digest URLs.** Presigned URLs with expiry are sufficient.
- **Real-time ingest.** Daily cron + `queue.txt` is enough.
- **A writer agent** that drafts artifacts from the wiki. A separate piece of work; out of scope for v1 of the researcher demo.

## Honesty checks while building

When tempted to add complexity, ask:

- Is this protecting against a real failure mode that has happened or is likely to happen? If no, skip it.
- Is this demonstrating something specific about Tigris, agent-shell, or the wiki pattern? If no, skip it.
- Could a reader tell *which* of the three pieces this code is showing off? If not, the code probably belongs somewhere else — or doesn't belong at all.

When in doubt, the README and `TIGRIS_FEATURES.md` are the source of truth for what's load-bearing. Keep them honest as you go.
