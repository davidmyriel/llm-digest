# Why agent-shell, honestly

The project rule is to not pitch tools that don't earn their place. This document is the audit. For every agent-shell feature `llm-digest` relies on, it states the problem, the fallback if you didn't use agent-shell, and an honest verdict on whether agent-shell is genuinely necessary or merely convenient.

You can read this and decide for yourself whether to keep agent-shell in the stack. If you skip it, you can fall back to `aws s3 sync` for everything; the project will still work, with the caveats noted below.

## Feature 1 — Atomic flush (write-back cache)

**What it is.** The agent's writes stay in memory until you call `flush()`. Either everything reaches the bucket, or nothing does.

**The problem it solves.** Two things, and the second is the bigger deal:

1. **Crash safety.** A nightly ingest can fail halfway: API rate limit, OOM in the runner, a malformed feed entry, a network blip. Without atomic flush, a partial sync leaves the wiki in an unknown state — some pages updated, some not, cross-references stale, the next run inheriting the mess.

2. **Same-run rollback without a restore primitive.** When `/lint-wiki` reports a critical failure mid-run, the script aborts without calling `flush()`. The bucket stays in its prior state because nothing was ever persisted. There is no separate restore step, no snapshot to roll back to, no race between "agent finished" and "rollback triggered" — the writes simply never landed. agent-shell v0.6.1 exposes no in-place restore primitive, and the design above means we don't need one.

**Without agent-shell.** You'd `aws s3 sync ./wiki s3://wiki` at the end of the run. If the runner crashes before that line, nothing is uploaded — fine. If the agent crashed during the run after writing some files, you'd be uploading a half-edited local copy. To get atomicity you'd write your own staging-then-promote: sync to a `staging/` prefix, do a server-side copy to `wiki/` only if the run completed cleanly. Doable, ~30 lines of script, fragile. To get the rollback story you'd add another layer: track which side is "live," coordinate cutover, handle interrupted cutovers.

**Verdict: load-bearing.** This is the strongest case for agent-shell in the stack. A daily unattended job with no human on call is exactly the workload where atomic semantics earn their cost — and atomic flush is doing double duty as the same-run rollback mechanism. **Keep it.**

## Feature 2 — Snapshot (built-in `snapshot` command)

**What it is.** `snapshot my-bucket --name pre-ingest-2026-05-04` creates a point-in-time copy of the bucket and prints a `snapshotVersion`. `snapshot my-bucket --list` lists existing snapshots. **There is no `snapshot --restore` subcommand** — the recovery primitive is `fork --snapshot <version>` (Feature 4). The `--name` is just a label; the version is the integer ID that `fork` consumes.

**The problem it solves.** Mechanical capability only. The actual policy — why we take snapshots and how we use them — is in Feature 3.

**Without agent-shell.** Same primitive in the Tigris API; you'd call it directly with a few lines of code.

**Verdict: convenient.** A wrapped one-liner in the same bash session as the rest of your work. Listed separately from Feature 3 so the lifecycle is unambiguous: `create → list → fork-from`, not `create → restore`. **Keep it for the ergonomic win.**

## Feature 3 — Snapshots as daily history

**What it is.** Each ingest run takes a `snapshot` of the bucket before doing anything. The snapshots accumulate as a daily history. Each snapshot has a `snapshotVersion` that `fork --snapshot <version>` consumes — that's how you walk back to a specific day.

**The problem it solves.** The same-run rollback for a *currently failing* run is handled by Feature 1 (skip `flush()` and the bucket is unchanged). But if a previous run *succeeded* and you only realize days later that its output was bad — the agent quietly hallucinated a contradiction, drifted from the schema, lost an entity page — you need a way back. Snapshots give you that historical record passively. They cost almost nothing to take and you only pay attention when you need them.

**Without agent-shell.** Same primitive in the Tigris API; you'd call it directly. Or version every object in the bucket and reconstruct manually. Or accept that rollback past today is just "restore from yesterday's git push of the wiki" — fine if the wiki is in a git repo, much harder if it lives in object storage.

**Verdict: convenient.** Snapshots are not load-bearing for the daily loop — Feature 1 already handles same-run rollback via skip-flush. Snapshots are a passive safety net for the rare case of multi-day drift, and the cost of taking one per run is negligible. Manual recovery via `fork llm-digest llm-digest-recovered --snapshot <version>` (then update `TIGRIS_STORAGE_BUCKET` to the recovered fork) is documented in `docs/06-snapshot-and-rollback.md` — be honest there about how rare this operation is. **Keep, but understand it's a convenience, not load-bearing.**

## Feature 4 — Fork (built-in `fork` command)

**What it is.** `fork my-bucket my-bucket-experiment` creates an instant copy-on-write fork. The fork is a real, independent bucket; writes to it don't affect the original; reads come from the original until you write.

**The problem it solves.** You want to try a new `CLAUDE.md` schema without committing to it on your real wiki. Or rerun ingestion against all your sources with a different model and compare. With copy-on-write, this is free regardless of how big the wiki is.

**Without agent-shell.** Without CoW, you'd `aws s3 cp --recursive` the entire bucket — slow, costs egress, and doubles storage until you delete one side.

**Verdict: depends on size.** For a personal-scale text-only wiki, copying is fast enough that you don't need CoW. For a wiki with binary sources (PDFs, audio) running into multi-GB territory, fork is the difference between "I can experiment freely" and "I can't afford to experiment."

**v1 does not include the `schema-experiment.yml` workflow** — defer until the wiki is large enough that copying hurts. The `fork` primitive is still in `shell.ts`'s surface because the manual recovery path (Feature 3) consumes `fork --snapshot <version>`. **Keep the primitive in v1; defer the experiment workflow to v2.**

## Feature 5 — Presign (built-in `presign` command)

**What it is.** `presign wiki/digest/2026-05-04.md --expires 86400` returns a time-limited URL anyone with the link can use to fetch that file.

**The problem it solves.** The daily digest is the user-facing artifact of this whole system. They need a way to actually read it without opening Obsidian — on their phone, in an email, in Slack. A presigned URL is the simplest way to ship a private artifact to the user without standing up a web server.

**Without agent-shell.** Same primitive in the Tigris/S3 SDKs; you'd call `getSignedUrl()` with a few lines. Or you'd post the digest to a public location (a public bucket, GitHub Pages) — but then it's public to the world, not just to you, which is wrong for personal notes.

**Verdict: useful.** The capability is in any S3-compatible store; agent-shell makes it a one-liner from the same script doing everything else. The reason it matters here is that the digest is the *output* of the whole pipeline — without delivery, the system doesn't actually do anything for the user. **Keep it.**

## Feature 6 — Multi-bucket mount

**What it is.** Mount more than one bucket in the same shell session at different paths.

**The problem it solves.** If you and a collaborator share a `sources/` corpus but each maintain a private wiki, you'd want one read-only mount of the shared sources bucket and one read-write mount of your personal wiki bucket.

**Without agent-shell.** You'd manage two AWS configs and sync from two places.

**Verdict: niche.** Only matters in the multi-user "shared sources, personal wikis" pattern. For solo use, you don't need this. **Defer to v2.** The v1 plan does not depend on it.

## Summary table

| Feature | Verdict | Reason |
|---|---|---|
| Atomic flush | Load-bearing | Same-run rollback for unattended runs is "skip flush"; also the crash-safety story. |
| Snapshots as daily history | Convenient | Passive safety net for multi-day drift; recovery via `fork --snapshot <version>`. |
| Fork | Depends on size | Earns its place once copying hurts. |
| Presign | Useful | Delivery of the digest to the user. |
| Multi-bucket mount | Niche | Defer to multi-user v2. |

If you are honest with yourself and the project doesn't actually involve overnight unattended runs (Feature 1's main case) or sharing the digest as a URL (Feature 5), agent-shell is doing less work and you might reasonably skip it. If you do want both, the bundle pays off.
