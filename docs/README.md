# docs/

User-facing documentation. The `01-quickstart.md` is the only one that's complete in this skeleton; the rest are stubs to be filled in by Claude Code following `../PLAN.md` Step 10.

## Outline

- [01-quickstart.md](./01-quickstart.md) — fork, configure, run. **Complete.**
- 02-tigris-setup.md — creating a bucket, generating access keys, permissions, regions.
- 03-github-secrets.md — every secret used by the workflows, what it's for, where to put it.
- 04-customizing-schema.md — editing `CLAUDE.md` for your domain. Worked examples for vector search, ML research, and personal reading log.
- 05-adding-feeds.md — finding RSS URLs for popular sources, using newsletter-to-RSS bridges, fallbacks for sites without feeds.
- 06-snapshot-and-rollback.md — same-run rollback (skip-flush via atomic write-back cache), manual recovery from a daily snapshot via `fork --snapshot <version>`, how to prune the snapshot history.
- 07-sharing-digests.md — presigned URL behavior, expiry, security caveats.

(`08-schema-experiments.md` is deferred to v2 along with the `schema-experiment.yml` workflow; see `AGENT_SHELL_FEATURES.md` Feature 4.)
