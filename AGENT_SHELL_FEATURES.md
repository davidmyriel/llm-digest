# Why agent-shell, honestly

The project rule is to not pitch tools that don't earn their place. This document is the audit. For every agent-shell feature `llm-digest` relies on, it states the problem, the fallback if you didn't use agent-shell, and an honest verdict on whether agent-shell is genuinely necessary or merely convenient.

You can read this and decide for yourself whether to keep agent-shell in the stack. If you skip it, you can fall back to `aws s3 sync` for everything; the project will still work, with the caveats noted below.

## Feature 1 — Atomic flush (write-back cache)

**What it is.** The agent's writes stay in memory until you call `flush()`. Either everything reaches the bucket, or nothing does.

**The problem it solves.** A nightly ingest can fail halfway: API rate limit, OOM in the runner, a malformed feed entry, a network blip. Without atomic flush, a partial sync leaves the wiki in an unknown state — some pages updated, some not, cross-references stale, the next run inheriting the mess.

**Without agent-shell.** You'd `aws s3 sync ./wiki s3://wiki` at the end of the run. If the runner crashes before that line, nothing is uploaded — fine. If the agent crashed during the run after writing some files, you'd be uploading a half-edited local copy. To get atomicity you'd write your own staging-then-promote: sync to a `staging/` prefix, do a server-side copy to `wiki/` only if the run completed cleanly. Doable, ~30 lines of script, fragile.

**Verdict: load-bearing.** This is the strongest case for agent-shell in the stack. A daily unattended job with no human on call is exactly the workload where atomic semantics earn their cost. **Keep it.**

## Feature 2 — Snapshot (built-in `snapshot` command)

**What it is.** `snapshot my-bucket --name pre-ingest-2026-05-04` creates a point-in-time, instantly-restorable copy of the entire bucket.

**The problem it solves.** Sometimes a "successful" ingest produces a wiki you don't want. The agent renamed a page it shouldn't have, hallucinated a contradiction, drifted from the schema. You want to roll back the whole bucket to before the ingest ran.

**Without agent-shell.** Same primitive exists in the Tigris API; you'd call it directly with a few lines of code. Or you'd version every object in the bucket and manually restore — much harder.

**Verdict: convenient.** The capability is in Tigris regardless. agent-shell wraps it as a one-line command you can invoke from inside the same bash session as the rest of your work. Worth using if you're already in agent-shell, not a reason to bring agent-shell in by itself. **Keep it for the ergonomic win.**

## Feature 3 — Auto-rollback on lint failure

**What it is.** Combination of Features 1 and 2: snapshot before ingest, lint after, restore the snapshot if lint reports critical failures.

**The problem it solves.** Without this, you trust the agent to fail gracefully when its output is bad. Agents often don't. They cheerfully produce a wiki that satisfies their immediate task while breaking the larger schema (orphan pages, dangling links, contradictions left unmarked).

**Without agent-shell.** You'd reimplement snapshot + restore on top of the raw Tigris API, then wire it into your script. Same logic, more glue.

**Verdict: useful, only because of Feature 1.** Auto-rollback is what makes the whole "scheduled, unattended" story believable. This is the pattern in `daily-ingest.yml` that justifies running the job overnight. **Keep it.**

## Feature 4 — Fork (built-in `fork` command)

**What it is.** `fork my-bucket my-bucket-experiment` creates an instant copy-on-write fork. The fork is a real, independent bucket; writes to it don't affect the original; reads come from the original until you write.

**The problem it solves.** You want to try a new `CLAUDE.md` schema without committing to it on your real wiki. Or rerun ingestion against all your sources with a different model and compare. With copy-on-write, this is free regardless of how big the wiki is.

**Without agent-shell.** Without CoW, you'd `aws s3 cp --recursive` the entire bucket — slow, costs egress, and doubles storage until you delete one side.

**Verdict: depends on size.** For a personal-scale text-only wiki, copying is fast enough that you don't need CoW. For a wiki with binary sources (PDFs, audio) running into multi-GB territory, fork is the difference between "I can experiment freely" and "I can't afford to experiment." Include the workflow (`schema-experiment.yml`) but acknowledge it's only earning its place once your wiki is big enough that copying hurts. **Keep, with a note.**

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
| Atomic flush | Load-bearing | Defines whether unattended runs are safe. |
| Snapshot | Convenient | Real capability, ergonomic wrapper. |
| Auto-rollback | Useful | Makes "scheduled, unattended" believable. |
| Fork | Depends on size | Earns its place once copying hurts. |
| Presign | Useful | Delivery of the digest to the user. |
| Multi-bucket mount | Niche | Defer to multi-user v2. |

If you are honest with yourself and the project doesn't actually involve overnight unattended runs (Feature 1's main case) or sharing the digest as a URL (Feature 5), agent-shell is doing less work and you might reasonably skip it. If you do want both, the bundle pays off.
