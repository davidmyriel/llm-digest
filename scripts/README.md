# scripts/

Implementation lives here. All files in this directory are **stubs** intended for Claude Code to fill in following `../PLAN.md`.

## Files to create

Per `PLAN.md`:

| File | Purpose | Plan step |
|---|---|---|
| `lib/storage.ts` | Wraps `@tigrisdata/storage` for snapshot, presign, fork. **No** staging-then-promote — agent-shell handles it. | Step 3 |
| `lib/state.ts` | Read/write `state.json` directly via `@tigrisdata/storage` (bypasses agent-shell). | Step 4 |
| `lib/feeds.ts` | Read `config/feeds.txt`, fetch RSS, return new items. | Step 5 |
| `lib/shell.ts` | `mountWikiBucket()` and `withMountedBucket(fn)`. Owns the agent-shell lifecycle. The flush-on-clean-return / discard-on-throw helper is in this file. | Step 6 |
| `lib/tools.ts` | Tool definitions (Anthropic SDK format) and implementations. Implementations route every write through the shell handle. | Step 7 |
| `lib/agent-loop.ts` | The custom SDK agent loop. Calls `client.messages.create`, dispatches `tool_use` blocks, loops until `end_turn`. | Step 8 |
| `ingest.ts` | The daily ingest entry point — run by `daily-ingest.yml`. | Step 9 |
| `digest.ts` | Weekly roll-up — run by `weekly-digest.yml`. | Step 10 |
| `share.ts` | Presigning + Slack notification helper. | Step 9/10 |
| `experiments/shell-flush.ts` | Verifies agent-shell's atomic-flush semantics. Run once during Step 6 to confirm "throw before flush leaves the bucket unchanged" actually holds. | Step 6 |

(`experiment.ts` and `schema-experiment.yml` are deferred to v2; see `TIGRIS_FEATURES.md` Tigris-3.)

## What changed from the previous plan

The old design used `@anthropic-ai/claude-code` in headless `-p` mode and reinvented atomic rollback as a `withStagingPromote` pattern in `lib/storage.ts`. That design is gone.

The current design uses `@anthropic-ai/sdk` directly with a custom agent loop and gets atomic rollback structurally from `@tigrisdata/agent-shell`. Two consequences for this directory:

1. **No `withStagingPromote`, no `gcStagingPrefixes`.** Those helpers don't exist in this design. If you find yourself reaching for them, re-read `TIGRIS_FEATURES.md` — agent-shell is what replaces them.
2. **No slash commands in `.claude/commands/`.** The old `/ingest-batch`, `/lint-wiki`, `/compile-digest` etc. were Claude-Code-specific affordances. In the SDK-loop design, the equivalent work is done in one pass: the user prompt asks the agent to ingest the URLs and save a digest; the tool implementations enforce the schema; the agent calls `save_digest` near the end. The `.claude/commands/` directory has been removed.

## Conventions

- TypeScript, ES modules.
- All side-effecting functions accept an optional `config?: TigrisStorageConfig` so they're trivially testable with a mocked SDK module (or a real test bucket in Step 12).
- All scripts read configuration from environment variables — never from hardcoded paths.
- All scripts log structured JSON to stdout for the runner to capture, plus human-readable progress to stderr.
- All scripts exit non-zero on any unhandled error so the workflow fails loudly.

## Don't do this

- Don't add any feature not described in `PLAN.md` without first updating `PLAN.md` and `TIGRIS_FEATURES.md`.
- Don't add a vector database, an embedding model, or a retrieval layer. The wiki pattern doesn't use them.
- Don't add a `staging/<runId>/` prefix in the bucket. agent-shell's flush is the atomic promote; reinventing the staging pattern in user code defeats the purpose of pulling agent-shell into the stack.
- Don't switch the runner back to `@anthropic-ai/claude-code`. The SDK is in-process; agent-shell can only see writes from in-process tool implementations. See `TIGRIS_FEATURES.md` Shell-1 for why.
- Don't reach for additional Tigris-specific features without justifying them in `TIGRIS_FEATURES.md`.
