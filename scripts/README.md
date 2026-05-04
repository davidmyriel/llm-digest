# scripts/

Implementation lives here. All files in this directory are **stubs** intended for Claude Code to fill in following `../PLAN.md`.

## Files to create

Per `PLAN.md`:

| File | Purpose | Plan step |
|---|---|---|
| `lib/storage.ts` | Thin wrapper over `@tigrisdata/storage` (withStagingPromote, snapshot, presign, fork, gcStagingPrefixes). No `restore` — same-run rollback is "throw out of withStagingPromote → never promote." | Step 3 |
| `lib/state.ts` | Read/write `state.json` in the bucket | Step 4 |
| `lib/feeds.ts` | Read `config/feeds.txt`, fetch RSS, return new items | Step 5 |
| `lib/agent.ts` | Headless Claude Code invocation wrapper | Step 6 |
| `ingest.ts` | The daily ingest entry point — run by `daily-ingest.yml` | Step 7 |
| `digest.ts` | Weekly roll-up — run by `weekly-digest.yml` | Step 7 |
| `share.ts` | Presigning + Slack notification (v1 is Slack-only) | Step 7 |

(`experiment.ts` and `schema-experiment.yml` are deferred to v2; see `TIGRIS_FEATURES.md` Feature 3.)

## Conventions

- TypeScript, ES modules.
- All side-effecting functions accept an optional `config?: TigrisStorageConfig` so they're trivially testable with a mocked SDK module (or a real test bucket in Step 9).
- All scripts read configuration from environment variables — never from hardcoded paths.
- All scripts log structured JSON to stdout for the runner to capture, plus human-readable progress to stderr.
- All scripts exit non-zero on any unhandled error so the workflow fails loudly.

## Don't do this

- Don't add any feature not described in `PLAN.md` without first updating `PLAN.md` and `TIGRIS_FEATURES.md`.
- Don't add a vector database, an embedding model, or a retrieval layer. The wiki pattern doesn't use them.
- Don't reach for additional Tigris-specific features without justifying them in `TIGRIS_FEATURES.md`.
