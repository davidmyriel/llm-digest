# Anatomy of the loop

This is the document the project rule cares about most. If you're evaluating the Tigris stack, this walks you through what `@anthropic-ai/sdk`, `@tigrisdata/agent-shell`, and `@tigrisdata/storage` look like when composed cleanly. The four files we'll read together total ~1100 lines of TypeScript; the supporting layer (state, storage, feeds, share, cli, digest) adds another ~600. Small enough to read in an afternoon, every byte aligned with one of three jobs.

The shape, restated from [`ARCHITECTURE.md`](../ARCHITECTURE.md):

```
   tool calls                                    flush() / discard()
   from the model                                       ↓
        ↓                                         ┌──────────┐
   ┌──────────┐    shell.writeFile(path,body)    │  Tigris  │
   │  agent   │  ─────────────────────────────►  │  bucket  │
   │  loop    │                                   │          │
   │ (SDK)    │  ◄─────────────────────────────  │          │
   └──────────┘    shell.readFile(path)           └──────────┘
        │                                            ▲
        │                                            │ atomic
        │                                            │ promote
        ▼                                            │
   tool results                          ┌─────────────────────┐
   back to the model                     │  agent-shell        │
                                         │  (in-process buffer)│
                                         └─────────────────────┘
```

We're going to read four files together:

1. [`scripts/lib/shell.ts`](../scripts/lib/shell.ts) — the agent-shell mount + lifecycle wrapper.
2. [`scripts/lib/agent-loop.ts`](../scripts/lib/agent-loop.ts) — the SDK loop.
3. [`scripts/lib/tools.ts`](../scripts/lib/tools.ts) — tool definitions and impls.
4. [`scripts/ingest.ts`](../scripts/ingest.ts) — the orchestration.

The whole demo's value is in how short each piece is and how cleanly they compose.

## 1. `shell.ts` — the buffer

`mountWikiBucket(opts?)` constructs a `TigrisShell` from `@tigrisdata/agent-shell` (auto-mounts the configured bucket at `/workspace`) and returns a `WikiBucketHandle`:

```ts
export interface WikiBucketHandle {
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  listDir(path: string): Promise<string[]>;
  mkdir(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  flush(): Promise<void>;
  discard(): Promise<void>;
}
```

`readFile`/`writeFile` delegate to the underlying just-bash engine (`shell.engine.readFile`/`writeFile`). The other FS ops use `shell.exec("ls -1 ...")` etc. — just-bash provides the bash environment.

Internally, every write goes into a JS-side write-through buffer in the agent-shell instance. **No bytes leave the process until `flush()` is called.** That property is what the rest of the design rests on.

`withMountedBucket(fn, opts?)` is the lifecycle wrapper:

```ts
export async function withMountedBucket<T>(
  fn: (shell: WikiBucketHandle) => Promise<T>,
  opts: WithMountedBucketOpts = {},
): Promise<T> {
  const shell = opts.handle ?? mountWikiBucket(opts);
  try {
    const result = await fn(shell);
    await shell.flush();
    return result;
  } catch (e) {
    await shell.discard();
    throw e;
  }
}
```

That's the whole rollback story in nine lines. **Throw → no flush → bucket unchanged.** No staging prefix, no garbage collection, no two-phase commit. agent-shell's buffer being in process memory makes "discard" trivial: it's just `let discarded = true` plus a guard on subsequent ops.

## 2. `agent-loop.ts` — the dispatcher

`runAgent({ shell, systemPrompt, userPrompt, tools })` is a textbook agent loop. Initialize messages, call `client.messages.create`, append the response, dispatch tool_use blocks, loop until `end_turn` or the iteration cap.

The interesting line is the tool dispatch:

```ts
for (const block of response.content) {
  if (block.type !== "tool_use") continue;
  const tool = tools.find((t) => t.spec.name === block.name);
  if (!tool) { /* surface as is_error tool_result */ continue; }
  try {
    const result = await tool.impl(block.input, { shell: opts.shell });
    toolResults.push({ type: "tool_result", tool_use_id: block.id, content: result });
  } catch (e) {
    if (e instanceof ToolError) {
      // Recoverable. Surface as is_error; the model retries on the next turn.
      toolResults.push({
        type: "tool_result", tool_use_id: block.id,
        content: e.message, is_error: true,
      });
    } else {
      // Non-recoverable. Propagate. withMountedBucket's catch fires;
      // discard() is called; bucket stays unchanged.
      throw e;
    }
  }
}
```

Two error classes, two semantics:

- **`ToolError`** is recoverable — bad input, model emitted a path that doesn't pass validation, etc. The model sees the `is_error: true` tool_result on the next turn and corrects. The buffer keeps whatever previous tool calls staged; that's fine because the buffer only lands if the loop returns clean.
- **Anything else** propagates. In production the only thing wrapping the loop is `withMountedBucket`, which catches and calls `discard()`. The bucket is unchanged.

Prompt caching is on by default — `cache_control: { type: "ephemeral" }` on the system prompt and the last tool spec. The system + tools combination is identical on every iteration of one `runAgent`, so the cache cuts prompt cost meaningfully on multi-turn ingest.

`runAgent` also accepts an optional `onIteration(info)` callback that fires after each response (before tool dispatch) with the iteration number, stop_reason, tool names invoked, and per-iteration + cumulative token counts. Without it, a long agent run is silent — `ingest.ts` wires it to print a one-line progress message per turn so a stuck loop is diagnosable in real time.

The model (`claude-sonnet-4-6`), temperature (`0`), max tokens (`4096`), and iteration cap (`50`) are all const defaults at the top of the file. Override by passing the option.

## 3. `tools.ts` — the surface the model sees

Seven v1 tools:

```
read_source(path)                         → read sources/<path>
write_source(path, content)               → write sources/articles/<path>
read_wiki_page(path)                      → read wiki/<path>
write_wiki_page(path, frontmatter, body)  → validate + write wiki/<path>
list_wiki(prefix?)                        → list wiki/<prefix>
fetch_url(url)                            → HTTP GET; HTML is run through
                                            Mozilla Readability to drop
                                            nav/comments/scripts (90%+
                                            token reduction in practice)
save_digest(date, body)                   → write wiki/digest/<date>.md
```

Each is a `{ spec, impl }` pair. The spec is JSON Schema 2020-12 (Anthropic SDK shape). The impl takes the parsed input plus a `{ shell }` context and returns a string (the tool_result content).

The most interesting validator is `write_wiki_page`'s frontmatter check. It's a zod discriminated union mirroring `CLAUDE.md`'s four page types:

```ts
const wikiFrontmatter = z.discriminatedUnion("type", [
  sourceSummaryFrontmatter,  // type: "source-summary", source, title, url, published, ingested
  entityFrontmatter,         // type: "entity", entity-type, created, last-updated
  conceptFrontmatter,        // type: "concept", created, last-updated
  digestFrontmatter,         // type: "digest", date, sources-ingested, ...
]);
```

If the model sends a `frontmatter.type` that isn't in the union — or a known type with a missing required field — the validator throws `ToolError`. The agent loop catches it, surfaces as `tool_result.is_error`, the model retries with corrected frontmatter. **This is where the schema becomes load-bearing**: a wiki page can't land in the bucket without passing the validator first, which means the buffer never holds a malformed page.

If the agent can't recover (bad-frontmatter retry exceeds iteration cap), the cap-exceeded error escapes the loop, `withMountedBucket` catches, `discard` fires, bucket unchanged. Same end state as a single non-recoverable error.

## 4. `ingest.ts` — the orchestration

The whole daily run, in pseudocode:

```
state    = state.read()
feeds    = feeds.fetchAll(config/feeds.txt)   // local repo file
queue    = readQueue()                         // bucket via SDK
newUrls  = state.dedupe(state, [...feeds, ...queue])
if newUrls.length === 0: exit 0

snapshot(BUCKET, "pre-ingest-<runId>")         // daily history

await withMountedBucket(async (shell) => {
  const { stopReason, ...result } = await runAgent({
    shell,
    systemPrompt: <CLAUDE.md>,
    userPrompt: buildUserPrompt(today, newUrls),
    tools,
  });
  if (stopReason !== "end_turn") throw ...
  if (!await shell.exists(`wiki/digest/${today}.md`)) throw ...
})

// withMountedBucket has flushed atomically. Now metadata + delivery.
state.write({ ingestedUrls: ..., lastRunAt: now, lastRunStatus: "ok", ... })
clearQueue()
const url = await presign(`wiki/digest/${today}.md`, 30 * 86400)
await postToSlack(SLACK_WEBHOOK_URL, formatSlackMessage(today, url, newUrls.length))
```

Two things to notice:

1. **`state.json` is written *after* `flush()` succeeds**, via the SDK directly — not through agent-shell. State is metadata about the runner, not user-facing wiki content; we want it written only on a successful run, *after* the user-visible bucket state changes have already landed. If `flush()` throws (rare; usually means a Tigris-side problem), state isn't updated, and the next run sees the same `ingestedUrls` and re-ingests.

2. **The post-flush state.write / queue clear / presign / Slack post are *not* atomic with each other.** If state.write succeeds but Slack post fails, the wiki is updated, state knows it, but no notification went out. The user finds the digest URL in the GitHub Actions logs (search for `ingest.presigned`) and can post it manually. That's an acceptable v1 trade-off — the alternative would be wrapping these in their own retry-or-rollback machinery, which would be more code than the rest of the system.

## The failure path, walked through

Suppose the agent emits a `write_wiki_page` call with `frontmatter.type: "personn"` (typo).

1. **Loop iteration N**: model emits `tool_use{ name: "write_wiki_page", input: { path: ..., frontmatter: { type: "personn", ... }, body: ... } }`.
2. **`writeWikiPage.impl(input, { shell })`**: zod's `wikiFrontmatter.safeParse(input.frontmatter)` returns `success: false` because `"personn"` isn't in the discriminator. impl throws `ToolError("write_wiki_page: frontmatter fails CLAUDE.md schema — ...")`.
3. **Agent loop catches**: `e instanceof ToolError` is true. Push `tool_result { is_error: true, content: <error message> }` to `toolResults`. Continue.
4. **Loop iteration N+1**: model sees the is_error tool_result, corrects `"personn"` → `"person"`, emits another `tool_use`.
5. **Validator passes this time**: shell.writeFile lands in the buffer.

If instead the model can't figure out the right type (e.g., it's confused about the page type, keeps emitting "personn" or other typos for 50 iterations):

1. Iteration cap is hit. `runAgent` throws `AgentError("iteration cap 50 reached without end_turn")`.
2. `withMountedBucket`'s catch fires. `await shell.discard()`. The buffer (which had whatever earlier-iteration writes succeeded) is dropped.
3. The exception propagates up to `ingest.ts` `main()`'s `.catch()`, which logs `ingest.failed` and exits 1.
4. The Tigris bucket's `wiki/`, `sources/`, and `state.json` are byte-for-byte identical to before the run. `pre-ingest-<runId>` snapshot exists in the bucket's snapshot history (taken before `withMountedBucket`).
5. Slack receives nothing. The GitHub Action shows red. Investigate.

This is what `scripts/experiments/shell-flush.ts` verifies against a real bucket: write a sentinel inside `withMountedBucket`, throw, re-mount and confirm the sentinel didn't land. (See [`06-snapshot-and-rollback.md`](./06-snapshot-and-rollback.md).)

## Why this composes cleanly

Three pieces, three jobs:

- **CLAUDE.md** is the schema and the system prompt. It's the product the user reads, also the rules the agent follows.
- **`@tigrisdata/agent-shell`** is the rollback layer. It sits between the agent loop's tool dispatches and the actual bucket — every tool write goes through it; commit happens once at the end; abandonment is structural.
- **`@tigrisdata/storage`** is the durability layer. snapshot / fork / presign live here, plus the underlying `put`/`get`/`list`/`head` that `state.ts` uses for metadata that shouldn't go through the buffer.

The textbook agent loop in `agent-loop.ts` doesn't know any of this. It calls `tool.impl(input, { shell })` and trusts the impl to do the right thing. Tool impls trust the shell to buffer. The shell trusts agent-shell's atomic flush. agent-shell trusts Tigris.

You could swap any one of these layers without rewriting the others. Replace agent-shell with a different write-back-buffer library: nothing else changes. Replace Tigris with another S3-compatible store that supports CoW fork: drop in. Replace the schema in `CLAUDE.md`: tools.ts validators get updated, but agent-loop.ts and shell.ts don't.

That's the demo. ~1700 lines of TypeScript across the SDK code, every byte aligned with one of those three jobs, no piece doing work that another piece is also doing.

## Where to look next

- `scripts/lib/shell.ts` and its [tests](../scripts/lib/shell.test.ts) — the rollback wrapper, eight lines of fn+catch you should be able to read in one breath.
- `scripts/lib/agent-loop.ts` and its [tests](../scripts/lib/agent-loop.test.ts) — the textbook loop with the two-class error split.
- `scripts/lib/tools.ts` — for an example of the per-tool validation pattern.
- `scripts/experiments/shell-flush.ts` — the load-bearing claim, written down as a passing assertion.
