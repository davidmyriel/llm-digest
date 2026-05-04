# Why Tigris features earn their place

The project rule is to not pitch tools that don't earn their place. This document is the audit. For every Tigris feature `llm-digest` relies on, it states the problem, the fallback if you didn't use Tigris, and an honest verdict on whether the feature is genuinely necessary or merely convenient.

Tigris is S3-compatible, so the bulk of what we do (`put`, `get`, `list`, `remove`, server-side rename via `updateObject`) could in principle be served by any S3 store. The Tigris-specific features below are what make Tigris earn its place over generic S3 + ad-hoc tooling.

## Feature 1 — Staging-then-promote

**What it is.** A pattern, not a Tigris primitive: every ingest run writes new and modified files to a `staging/<runId>/` prefix in the bucket. Only when the run passes lint and is ready to commit does the script rename each staged object into its live location (`wiki/`, `sources/`). On failure, the staging prefix is orphaned and garbage-collected by the next run.

It's about ~30 lines we own in `scripts/lib/storage.ts`. The Tigris primitives it leans on are vanilla `put`, `list`, and `updateObject(path, { key })` for the server-side rename within a bucket. Nothing exotic.

**The problem it solves.** Two things, both load-bearing for unattended runs:

1. **Crash safety.** A nightly ingest can fail halfway: API rate limit, OOM in the runner, a malformed feed entry, a network blip. The Tigris bucket's live state must never reflect a half-edited wiki. Staging-then-promote means the live state only ever reflects the result of a complete, lint-clean run.

2. **Same-run rollback without a snapshot restore.** When `/lint-wiki` reports a critical failure mid-run, the script aborts before promoting. The staging prefix is orphaned; the live state is unchanged. There's nothing to roll back from because the live tree was never touched. (Tigris does have snapshots — see Feature 2 — but those are for multi-day historical recovery, not same-run abort.)

**Without staging-then-promote.** You'd `aws s3 sync ./working/ s3://bucket/wiki/` at the end of the run and accept that a runner crash mid-sync leaves the live tree partly updated. Or you'd reinvent the staging pattern with marker files and two-phase commits — same logic, badly. The ~30 lines we own are the honest cost.

**Failure modes:**

- **Runner crashes during the promote step.** Some staged objects have been renamed into `wiki/`, others haven't. The next run's `gcStagingPrefixes` cleans up the orphaned staging prefix, but the live tree is partially updated — a small subset of the day's writes landed. Mitigation: keep the daily snapshot (Feature 2) so a multi-day rollback is possible if the partial update turns out to be harmful.
- **Runner crashes before promote.** Cleanest outcome — staging prefix exists, live tree untouched. Next run GCs.
- **Two runs overlap.** Concurrency is constrained by `concurrency: ingest` in `daily-ingest.yml`, so this shouldn't happen. If it ever does, each run's `runId` namespaces its staging prefix; promotes are object-level, so the worst case is "run B promotes its version of `wiki/foo.md` over run A's." Live state is consistent at every moment.
- **`gcStagingPrefixes` deletes a still-running run's staging.** GC threshold defaults to 24h based on S3 `LastModified`; the daily-ingest workflow times out at 30 minutes. As long as the threshold stays well above the timeout, this can't happen.

**Verdict: load-bearing.** Same-run rollback is the gate that makes "scheduled, unattended" believable, and staging-then-promote is what implements it. ~30 lines we own and understand, on top of S3-compatible primitives we'd be using anyway.

## Feature 2 — Snapshots as daily history

**What it is.** `createBucketSnapshot(bucketName, { name })` takes a point-in-time snapshot of the bucket and returns a `snapshotVersion` string. The snapshots accumulate as a daily history. Each snapshot is consumable by `createBucket(forkName, { sourceBucketName, sourceBucketSnapshot })` (Feature 3) — that's the recovery primitive.

Each ingest run takes a snapshot before promoting, named `pre-promote-<runId>`. On a clean run, the snapshot exists permanently as a historical record. On a failed run, the snapshot exists too — there was just nothing meaningful in it because the live tree wasn't touched.

**The problem it solves.** Same-run rollback is handled by Feature 1. Snapshots cover the next failure category up: a successful run that turns out, days later, to have produced a wiki you don't want. The agent quietly hallucinated a contradiction, drifted from the schema, lost an entity page. Snapshots give you a way back.

**Without Tigris snapshots.** You'd version every object in the bucket and reconstruct manually (possible with S3 versioning, but messy at the level of "give me yesterday's wiki"). Or sync the wiki to a separate git repo on every successful run — a real option, doubles the storage layer.

**Verdict: convenient.** Snapshots are not load-bearing for the daily loop — Feature 1 already handles same-run rollback. They're a passive safety net for the rare case of multi-day drift, and the cost of taking one per run is negligible. Manual recovery via `createBucket(recoveredName, { sourceBucketName, sourceBucketSnapshot })` (then point `TIGRIS_STORAGE_BUCKET` at the recovered fork) is documented in `docs/06-snapshot-and-rollback.md`. **Keep, but understand it's a convenience, not load-bearing.**

## Feature 3 — Fork

**What it is.** `createBucket(forkName, { sourceBucketName, sourceBucketSnapshot? })` creates an instant copy-on-write fork of an existing bucket. The fork is a real, independent bucket; writes to it don't affect the original; reads come from the original until you write.

**The problem it solves.** Two cases:

1. **Manual recovery from a daily snapshot** (the Feature 2 path). Fork the snapshot into a recovery bucket, swap your `TIGRIS_STORAGE_BUCKET` secret, get on with your day.
2. **Schema experimentation** — try a new `CLAUDE.md` schema or a different model against the existing wiki without committing to it. Deferred to v2 because the gain only matters once the wiki is large enough that copying hurts.

**Without copy-on-write fork.** You'd `aws s3 cp --recursive` the entire bucket — slow, costs egress, doubles storage until you delete one side.

**Verdict: depends on size.** For a personal-scale text-only wiki, copying is fast enough that you don't need CoW. For multi-GB wikis with binary sources, fork is the difference between "I can recover/experiment freely" and "I can't afford to." `fork()` stays in `storage.ts`'s surface in v1 because the manual recovery path consumes it. **v1 keeps the primitive but defers the experiment workflow to v2.**

## Feature 4 — Presign

**What it is.** `getPresignedUrl(path, { expiresIn })` returns a time-limited URL anyone with the link can use to fetch that object.

**The problem it solves.** The daily digest is the user-facing artifact of this whole system. They need a way to read it without opening Obsidian — on their phone, in an email, in Slack. A presigned URL is the simplest way to ship a private artifact to the user without standing up a web server.

**Without presigned URLs.** Either post the digest to a public bucket (then it's public to the world, not just you — wrong for personal notes) or stand up an authenticating proxy (overkill).

**Verdict: useful.** The capability exists in any S3-compatible store; it's not Tigris-specific. The reason it matters here is that the digest is the *output* of the whole pipeline — without delivery, the system doesn't actually do anything for the user. **Keep it.**

## Summary table

| Feature | Verdict | Reason |
|---|---|---|
| Staging-then-promote | Load-bearing | Same-run rollback for unattended runs; ~30 lines we own. |
| Snapshots as daily history | Convenient | Passive safety net for multi-day drift; recovery via `createBucket(..., { sourceBucketSnapshot })`. |
| Fork | Depends on size | Earns its place once copying hurts. |
| Presign | Useful | Delivery of the digest to the user. |

If your project doesn't actually involve overnight unattended runs (Feature 1's main case) or sharing the digest as a URL (Feature 4), Tigris is doing less work and you might reasonably drop it for plain S3 + ad-hoc tooling. If you do want both, Tigris's snapshot/fork primitives shave real lines off the v2 story even if they're not load-bearing today.
