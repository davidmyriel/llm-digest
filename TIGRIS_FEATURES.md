# Why each piece earns its place

The project rule is to not pitch tools that don't earn their place. This document is the audit. For every primitive `llm-digest` relies on — across Tigris, agent-shell, and the LLM-wiki pattern — it states what the primitive is, what problem it solves, what fails without it, and an honest verdict.

`llm-digest` is a reference implementation. The audience is developers evaluating the Tigris stack. "Earning its place" here is measured against that demonstration goal: a primitive earns its place by being load-bearing for a clean, end-to-end demo of the three pieces composing.

## The three layers

```
┌─────────────────────────────────────────────────────────────┐
│  LLM-wiki pattern                                            │
│  CLAUDE.md schema, page types, cross-links, conflict rules   │
│  ───────────────────────────────────────────────────────     │
│  This is the product. The thing the user reads.              │
└─────────────────────────────────────────────────────────────┘
              ↑ writes through tool implementations
┌─────────────────────────────────────────────────────────────┐
│  agent-shell                                                 │
│  Mounted virtual FS, atomic flush, structural rollback       │
│  ───────────────────────────────────────────────────────     │
│  This is the rollback. Throw → discard → live tree clean.    │
└─────────────────────────────────────────────────────────────┘
              ↑ flushes to
┌─────────────────────────────────────────────────────────────┐
│  Tigris                                                      │
│  Bucket, snapshots, copy-on-write fork, presigned URLs       │
│  ───────────────────────────────────────────────────────     │
│  This is durability and delivery.                            │
└─────────────────────────────────────────────────────────────┘
```

Tigris is S3-compatible, so the bulk of what we do (`put`, `get`, `list`) could be served by any S3 store. The Tigris-specific features below — snapshots, copy-on-write fork, presigned URLs — are what make Tigris earn its place over generic S3 + ad-hoc tooling.

## Tigris primitives

### Tigris-1 — The bucket itself

**What it is.** A durable, S3-compatible object store the agent-shell layer mounts and flushes to.

**The problem it solves.** A nightly unattended job needs storage that any runner — today's GitHub Actions runner, tomorrow's, a manual-trigger run from your laptop — can mount and find the same wiki in. Local disk on the runner is gone after the job ends; the wiki has to live somewhere durable and shared.

**Without it.** You'd commit the wiki to git. That works at small scale (and is the right answer for a personal-use minimum-viable version), but it doesn't compose with agent-shell, doesn't give you presigned URLs for sharing, and doesn't give you snapshots or copy-on-write forks. A reference implementation for the Tigris stack can't substitute git here without dropping the demo.

**Verdict: load-bearing for the demo.** The bucket is the floor everything else stands on.

### Tigris-2 — Snapshots

**What it is.** `createBucketSnapshot(bucketName, { name })` takes a point-in-time snapshot and returns a `snapshotVersion`. Snapshots accumulate as a daily history, consumable later by `createBucket(forkName, { sourceBucketName, sourceBucketSnapshot })`.

Each ingest run takes a snapshot before the agent loop runs, named `pre-ingest-<runId>`.

**The problem it solves.** Same-run rollback is handled by agent-shell (next section). Snapshots cover the next failure category up: a successful run that turns out, days later, to have produced a wiki you don't want. The agent quietly hallucinated a contradiction, drifted from the schema, lost an entity page. Snapshots give you a way back.

**Without Tigris snapshots.** You'd version every object in the bucket and reconstruct manually (possible with S3 versioning, messy at the level of "give me yesterday's wiki"). Or sync the wiki to a separate git repo on every successful run — a real option, doubles the storage layer.

**Verdict: convenient.** Not load-bearing for the daily loop — agent-shell already handles same-run rollback. Snapshots are a passive safety net for multi-day drift, and the cost of taking one per run is negligible. Manual recovery via `fork(srcBucket, recoveredName, { snapshotVersion })` is documented in `docs/06-snapshot-and-rollback.md`. **Keep, but call it convenient.**

### Tigris-3 — Copy-on-write fork

**What it is.** `createBucket(forkName, { sourceBucketName, sourceBucketSnapshot? })` creates an instant copy-on-write fork of an existing bucket. Writes to the fork don't affect the original; reads come from the original until you write.

**The problem it solves.** Two cases:

1. Manual recovery from a daily snapshot — fork the snapshot into a recovery bucket, swap your `TIGRIS_STORAGE_BUCKET` secret.
2. Schema experimentation — try a new `CLAUDE.md` or model against the existing wiki without committing to it. **Deferred to v2** because the gain only matters once the wiki is large enough that copying hurts.

**Without copy-on-write fork.** You'd `aws s3 cp --recursive` the entire bucket. Slow, costs egress, doubles storage until you delete one side.

**Verdict: depends on size.** For a personal-scale text-only wiki, copying is fast enough that you don't need CoW. The primitive stays in the surface area in v1 because the manual recovery path consumes it. The schema-experiment workflow is deferred. **Keep the primitive; demo the v2 workflow only if the wiki has grown enough to justify it.**

### Tigris-4 — Presigned URLs

**What it is.** `getPresignedUrl(path, { expiresIn })` returns a time-limited URL anyone with the link can use to fetch that object.

**The problem it solves.** The daily digest is the user-facing artifact of this whole system. They need a way to read it without opening Obsidian — on their phone, in an email, in Slack. A presigned URL is the simplest way to ship a private artifact to a single user without standing up a web server.

**Without presigned URLs.** Either post the digest to a public bucket (now public to the world, wrong for personal notes), stand up an authenticating proxy (overkill), or paste the markdown into the Slack message body (fine, but loses the "one URL you can share with a colleague" property).

**Verdict: useful.** The capability exists in any S3-compatible store; not Tigris-specific. It matters here because the digest is the *output* of the whole pipeline. **Keep.**

## agent-shell

### Shell-1 — Mounted virtual FS with atomic flush

**What it is.** `@tigrisdata/agent-shell` mounts a Tigris bucket as a JS-virtual filesystem. Tool implementations call `shell.writeFile(path, body)` and the write goes into a JS-side buffer. On `shell.flush()`, the entire buffer is promoted to the live bucket in one operation. On `shell.discard()` (or process exit before flush), the buffer is dropped and the bucket is byte-for-byte unchanged.

The `withMountedBucket(fn)` helper in `scripts/lib/shell.ts` wraps this lifecycle: mount, run `fn(shell)`, flush on clean return, discard on throw.

**The problem it solves.** Same-run rollback for unattended runs. A nightly ingest can fail halfway: schema violation surfaced by a tool's input validation, network blip, OOM. The Tigris bucket's live state must never reflect a half-edited wiki. agent-shell makes "throw out of the agent loop → bucket unchanged" a structural property of the runtime instead of a pattern you implement and maintain in user code.

**Without agent-shell.** You'd reinvent the rollback in user code as staging-then-promote: write to `staging/<runId>/`, run lint, on success server-side rename every staged object into its live location, on failure leave the staging prefix as garbage and run a periodic GC to clean it up. About thirty lines of code plus a separate GC pass plus the cognitive overhead of "which prefix is the live one" forever after. agent-shell deletes those thirty lines and the GC sweep both.

**Why this is the design choice.** The previous version of this project tried to use Claude Code in headless `-p` mode as the agent runner. Claude Code spawns as a child process and writes to the OS filesystem; agent-shell's JS-virtual buffer cannot see those writes. The runtime guarantee broke. The current design uses `@anthropic-ai/sdk` directly — the agent loop runs in our process, so every tool implementation can route through the agent-shell handle and the atomic-flush guarantee actually holds. See `docs/08-anatomy-of-the-loop.md` for the walkthrough.

**Failure modes.**

- **Process crashes during flush.** This is the only narrow window where partial state is theoretically possible. Verify in Step 6's experiment that agent-shell's flush is atomic (single-bucket-operation atomic) and not "write each file in order." If it's the latter, document it; the daily snapshot (Tigris-2) covers the partial-flush case as a passive safety net.
- **Process crashes before flush.** Cleanest outcome — buffer in process memory, gone with the process, bucket untouched.
- **Two runs overlap.** GitHub Actions `concurrency: ingest` prevents this at the workflow level. If it ever happens despite the gate, each run has its own mounted shell with its own buffer; the last `flush()` to land wins. Live state is consistent at every moment.

**Verdict: load-bearing for the demo.** This is the mechanism that makes "scheduled, unattended" believable, and it's the single most interesting thing the demo shows. Without agent-shell you have a working overnight researcher, but you've reinvented its safety story in user code. **Keep, document carefully, and walk through it in `08-anatomy-of-the-loop.md`.**

## LLM-wiki pattern

### Wiki-1 — `CLAUDE.md` as system prompt

**What it is.** The wiki schema — page types, naming conventions, cross-reference rules, conflict handling — lives in `CLAUDE.md` and is loaded as part of the system prompt for every agent loop run. The schema isn't a Tigris feature or an agent-shell feature; it's the actual product the user is consuming.

**The problem it solves.** Synthesis-at-ingest beats synthesis-at-query for tracking a fast-moving field. Without a schema, the agent produces a folder of summaries that re-derives the answer from scratch every time you read it. With a schema, the agent extends and updates a denser-over-time reference work — the page on `[[binary-quantization]]` accumulates provenance back to every paper that contributed to it. By month three, the wiki answers "what's the current state of X" in three seconds instead of "search HN."

**Without it.** The agent runs, summarizes today's articles, posts them to Slack, and the system is indistinguishable from a generic RSS-summary newsletter. The wiki pattern is the entire reason this project differentiates from the dozens of existing tools that summarize a feed.

**Verdict: this is the product.** Not load-bearing in the "what fails if we drop it" sense — load-bearing in the "without it there's no point" sense. The Tigris and agent-shell layers exist *to make this product reliable to run unattended*. **Keep, customize per-domain, and document customization in `04-customizing-schema.md`.**

## Summary table

| Layer | Primitive | Verdict | Reason |
|---|---|---|---|
| Tigris | Bucket | Load-bearing | Durable shared store any runner can mount. |
| Tigris | Snapshots | Convenient | Passive safety net for multi-day drift. |
| Tigris | Fork | Depends on size | Earns its place once copying hurts; v2 schema-experiment workflow consumes it. |
| Tigris | Presigned URLs | Useful | Delivers the digest to the user. |
| agent-shell | Mount + flush | Load-bearing | Atomic rollback as a structural property; replaces ~30 lines of staging-then-promote in user code. |
| LLM-wiki | `CLAUDE.md` schema | The product | Without it there's no project. |

## When you'd drop one

If your project doesn't actually involve overnight unattended runs, agent-shell's safety story is doing less work and you might reasonably write the staging-then-promote pattern in user code instead. If you don't need a public-shareable digest URL, presigned URLs are doing less work and you can paste the markdown into Slack. If your wiki stays at git-comfortable scale forever, the bucket itself can be replaced with git.

This document gets updated when the answers to those questions change. If you're tempted to add a new Tigris-specific code path, add a section to this document first — describe the problem, the fallback, and the verdict — and only then write the code.
