# Snapshots and rollback

Two failure horizons, two mechanisms. Same-run rollback is automatic and doesn't need any primitive beyond a thrown exception. Multi-day recovery uses Tigris snapshots and a manual fork.

## Same-run rollback (automatic)

This is the load-bearing claim of the redesign and the entire reason `@tigrisdata/agent-shell` is in the stack. Per [`TIGRIS_FEATURES.md`](../TIGRIS_FEATURES.md) Shell-1:

- Tool implementations write through a `WikiBucketHandle` (`shell.writeFile`, etc.).
- The handle's writes go into a JS-virtual buffer in process memory.
- On `flush()`, the buffer is promoted to the Tigris bucket.
- On `discard()` (called automatically when an exception escapes the agent loop), the buffer is dropped.

`scripts/lib/shell.ts`'s `withMountedBucket(fn)` wraps the lifecycle: it mounts the bucket, runs `fn(shell)`, calls `flush()` on clean return, calls `discard()` on any throw. Tool errors (`ToolError` from `scripts/lib/tools.ts`) get caught inside the agent loop and surfaced as `tool_result.is_error` so the model can retry — those *don't* trigger discard. Anything else (network failure, schema-violation that escapes recovery, iteration-cap exhausted) propagates and triggers discard.

**You don't do anything for same-run rollback.** It's structural — if a run is going to abort, the bucket is already untouched by the time the GitHub Action exits non-zero.

The signal that same-run rollback fired is the workflow run failing. Look at the run's stderr: `ingest.failed` event JSON, plus a stack trace.

## Daily snapshot history

Every successful or failed ingest run takes a snapshot of the bucket *before* mounting agent-shell, named `pre-ingest-<runId>` where `runId` is `YYYY-MM-DDTHH-MM-SS-<uuid8>`. Snapshots are cheap on the Tigris side; they accumulate as a daily log.

You can list them via the Tigris console, or in code:

```ts
import { listBucketSnapshots } from "@tigrisdata/storage";

const result = await listBucketSnapshots(process.env.TIGRIS_STORAGE_BUCKET!);
// result.data.snapshots: { snapshotVersion: string, name: string, createdAt: Date }[]
```

`scripts/lib/state.ts` also tracks recent snapshot records inside `state.json` under `state.snapshots: { name, createdAt }[]`. That's a convenience for inspecting recent history without an extra Tigris call; the bucket-side list is the source of truth.

## Multi-day recovery (manual)

If the wiki turns out to have drifted days ago (the agent quietly hallucinated a contradiction, dropped an entity page, etc.) and you want to roll back further than this morning's `flush()`:

```ts
import { fork, snapshot } from "./scripts/lib/storage.ts";
import { listBucketSnapshots } from "@tigrisdata/storage";

const bucket = process.env.TIGRIS_STORAGE_BUCKET!;
const snaps = await listBucketSnapshots(bucket);
const target = snaps.data!.snapshots.find(s => s.name.includes("2026-05-01"))!;

await fork(bucket, "llm-digest-recovered-2026-05-01", {
  snapshotVersion: target.snapshotVersion,
});
```

That creates an instant copy-on-write fork named `llm-digest-recovered-2026-05-01` whose contents match the bucket as of that snapshot. To switch your live system over:

1. Update the `TIGRIS_STORAGE_BUCKET` GitHub secret to the new fork name.
2. Re-run the daily-ingest workflow manually (Actions → daily-ingest → Run workflow).
3. Verify the digest URL points at the recovered wiki.
4. (Optional) Delete the old bucket via the Tigris console, or keep it as a record.

Forks are CoW — the operation is fast regardless of bucket size, and the fork doesn't double your storage until you actually write into it.

## Pruning the snapshot history

Snapshots accumulate forever by default. v1 doesn't auto-prune — manual cleanup when you notice (Tigris console → bucket → snapshots → delete). A reasonable retention policy:

- Keep the last 30 days of daily snapshots.
- Keep the Sunday-night snapshot from the past 12 weeks (one per week).
- Keep one snapshot per month from older than that.

The cost story is mild: snapshots share storage with the live bucket via reference counting, so the marginal cost per snapshot is essentially zero unless you've heavily rewritten the bucket since. For a personal-scale text wiki it's safe to keep more than the policy above; you'll never notice.

## What about the `pre-ingest` snapshot from a run that failed?

It's just a snapshot — Tigris doesn't know if the run that took it succeeded or not. When you list snapshots, both successful and aborted runs leave a `pre-ingest-<runId>` entry. They're equally fork-able.

## What about runs that "succeeded" in flushing a bad write?

This is the case where same-run rollback couldn't help — the agent emitted plausible-looking output, all validators passed, `withMountedBucket` flushed. The problem is the *content*, not the schema. That's exactly what daily snapshots cover: fork from yesterday's `pre-ingest` snapshot to revert.

## What next

- [`07-sharing-digests.md`](./07-sharing-digests.md) — once the wiki is in a state you trust, share its outputs.
- [`08-anatomy-of-the-loop.md`](./08-anatomy-of-the-loop.md) — to understand exactly where in the code the rollback decision happens.
