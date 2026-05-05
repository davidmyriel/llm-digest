# docs/

User-facing documentation.

## Outline

- [01-quickstart.md](./01-quickstart.md) — fork, configure, run.
- [02-tigris-setup.md](./02-tigris-setup.md) — creating a bucket, generating access keys, permissions, regions.
- [03-github-secrets.md](./03-github-secrets.md) — every secret used by the workflows, what it's for, where to put it.
- [04-customizing-schema.md](./04-customizing-schema.md) — editing `CLAUDE.md` for your domain. Worked examples for vector search, ML research, and personal reading log.
- [05-adding-feeds.md](./05-adding-feeds.md) — finding RSS URLs for popular sources, using newsletter-to-RSS bridges, fallbacks for sites without feeds.
- [06-snapshot-and-rollback.md](./06-snapshot-and-rollback.md) — same-run rollback (agent-shell `discard()` on throw), manual recovery from a daily snapshot via `fork(srcBucket, recoveredName, { snapshotVersion })`, how to prune the snapshot history.
- [07-sharing-digests.md](./07-sharing-digests.md) — presigned URL behavior, expiry, security caveats.
- [08-anatomy-of-the-loop.md](./08-anatomy-of-the-loop.md) — code walkthrough of `agent-loop.ts` and `shell.ts`. The document the project rule cares about most.

(`09-schema-experiments.md` is deferred to v2 along with the `schema-experiment.yml` workflow; see `TIGRIS_FEATURES.md` Tigris-3.)
