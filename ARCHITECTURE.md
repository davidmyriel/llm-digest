# Architecture

## The picture

```
┌────────────────────────────────────────────────────────────────────┐
│  GitHub repo: llm-digest                                            │
│  ─────────────────────────────────────────────────────────────────  │
│  • CLAUDE.md                  (the wiki schema — humans own this)   │
│  • config/feeds.txt           (RSS sources)                         │
│  • config/notify.yml          (where to deliver digests)            │
│  • .github/workflows/*.yml    (cron triggers)                       │
│  • scripts/                                                         │
│    ├── ingest.ts              (the main job)                        │
│    ├── lib/agent-loop.ts      (the SDK loop — heart of the demo)    │
│    ├── lib/shell.ts           (agent-shell mount + atomic flush)    │
│    ├── lib/tools.ts           (tool defs + impls routed to shell)   │
│    ├── lib/storage.ts         (snapshot + presign + fork)           │
│    ├── lib/state.ts           (state.json read/write)               │
│    └── lib/feeds.ts           (RSS fetching)                        │
└──────────────────────────────────┬─────────────────────────────────┘
                                   │ on schedule, push
                                   ▼
┌────────────────────────────────────────────────────────────────────┐
│  GitHub Actions runner                                              │
│  ─────────────────────────────────────────────────────────────────  │
│  1. fetch new feed items, dedupe vs. state.json                     │
│  2. snapshot bucket (daily history)                                 │
│  3. agent-shell mounts the bucket as a virtual FS                   │
│  4. SDK agent loop runs, calling tools that write through shell     │
│  5. on clean return: shell.flush() → atomic promote to bucket       │
│     on throw:        shell.discard()  → bucket byte-for-byte same   │
│  6. update state.json (only after flush)                            │
│  7. presign digest URL → POST to Slack                              │
└──────────────────────────────────┬─────────────────────────────────┘
                                   │
                                   │ Tigris S3 SDK (snapshot, presign, fork)
                                   │ + agent-shell flush  (atomic write batch)
                                   ▼
┌────────────────────────────────────────────────────────────────────┐
│  Tigris bucket: llm-digest                                          │
│  ─────────────────────────────────────────────────────────────────  │
│  ├── sources/                 (immutable raw fetched content)       │
│  ├── wiki/                    (LLM-maintained pages — live)         │
│  │   ├── concepts/                                                  │
│  │   ├── people/                                                    │
│  │   ├── papers/                                                    │
│  │   └── digest/              (one file per ingest run)             │
│  ├── inbox/                   (ad-hoc captures awaiting processing) │
│  ├── queue.txt                (URLs added between scheduled runs)   │
│  └── state.json               (which URLs have been ingested)       │
│                                                                     │
│  Note: no staging/ prefix. agent-shell's flush is the atomic        │
│  promote; there is no scratch tree to garbage-collect.              │
└──────────────────────────────────┬─────────────────────────────────┘
                                   │ rclone / s3fs / aws s3 sync (read side)
                                   ▼
┌────────────────────────────────────────────────────────────────────┐
│  Your laptop                                                        │
│  ─────────────────────────────────────────────────────────────────  │
│  • Obsidian on synced folder (read side; you don't write here)      │
└────────────────────────────────────────────────────────────────────┘
```

## The runtime sandwich

The interesting part of this project is how three layers compose. Read this section carefully.

```
   tool calls                                    flush() / discard()
   from the model                                       ↓
        ↓                                         ┌──────────┐
   ┌──────────┐    shell.writeFile(path,body)    │  Tigris  │
   │  agent   │  ─────────────────────────────►  │  bucket  │
   │  loop    │                                   │          │
   │ (SDK)    │  ◄─────────────────────────────  │          │
   └──────────┘    shell.readFile(path)           └──────────┘
        │              (initially served             ▲
        │               by the bucket;               │ atomic
        │               written-through              │ promote
        │               buffers shadow it)           │
        ▼                                            │
   tool results                          ┌─────────────────────┐
   back to the model                     │  agent-shell        │
                                         │  (in-process buffer)│
                                         └─────────────────────┘
```

The agent loop runs in your Node process and calls tool implementations directly. Tool implementations take a `shell` handle and call `shell.writeFile` / `shell.readFile` against it. The shell holds a write-through buffer in process memory; reads see the buffered version on top of the bucket. On `flush()`, the buffer is promoted to the bucket atomically. On `discard()` — or on a thrown exception that `withMountedBucket` catches — the buffer is dropped and the bucket is byte-for-byte unchanged.

The agent loop never writes to the OS filesystem. The bucket only ever sees a complete, lint-clean batch of writes or no writes at all. That property is the demonstration.

## Data flow

There are two flows. Most days only the first one runs.

### 1. Scheduled ingest (the main loop)

Triggered by `daily-ingest.yml` on a cron. Every step happens inside the GitHub Actions runner.

1. **Discover URLs.** Read `state.json` and `config/feeds.txt`. For each feed, fetch the RSS, dedupe against state. Append URLs from `queue.txt` (then truncate the queue). Result: a list of new URLs to ingest tonight. If empty, log and exit clean.
2. **Snapshot.** `createBucketSnapshot(BUCKET, "pre-ingest-<runId>")`. Daily history (Tigris-2 in `TIGRIS_FEATURES.md`); not the same-run rollback mechanism.
3. **Mount.** `withMountedBucket(async (shell) => { ... })` opens an agent-shell handle.
4. **Agent loop.** Call `runAgent({ shell, systemPrompt, userPrompt, tools })`. The system prompt is `CLAUDE.md`. The user prompt is "today's URLs are X, ingest them per the schema." The model emits `tool_use` blocks (`fetch_url`, `write_source`, `read_wiki_page`, `write_wiki_page`, `save_digest`); the loop dispatches each to its implementation, which routes through `shell`. The shell buffers the writes. The loop returns when the model emits `end_turn`.
5. **Decision.** If the agent loop threw at any point — schema violation in `write_wiki_page`, model error, network blip — `withMountedBucket` catches it, calls `shell.discard()`, the buffer is dropped, the bucket is unchanged. Notify and exit 1.
6. **Flush.** On clean return, `withMountedBucket` calls `shell.flush()`. The buffer is promoted to the bucket in one atomic operation. The live tree now reflects this run's writes.
7. **State.** Update `state.json` directly (bypassing the shell, which is unmounted at this point). Append new URLs, set `lastRunStatus: "ok"`, append the snapshot record.
8. **Deliver.** `getPresignedUrl("wiki/digest/<today>.md", { expiresIn: 30 * 86400 })`. POST the URL to Slack.

The atomic-flush property is the architectural claim. The repo's tests in Step 12 verify it by hash-comparing the bucket before and after a deliberately-failed run.

### 2. Ad-hoc capture

Between scheduled runs, the user can drop URLs into the queue without waiting for the next cron. An iOS Shortcut, Chrome bookmarklet, or direct edit in the Tigris web UI appends to `queue.txt`. The next scheduled run picks it up alongside that day's RSS.

The webhook that ingests phone-friendly URLs is **not part of v1**. v1 ships the queue file; setting up the capture endpoint is a doc note in `05-adding-feeds.md` for users who want it.

## The agent loop

`scripts/lib/agent-loop.ts` is short on purpose. The pseudocode:

```typescript
async function runAgent({ shell, systemPrompt, userPrompt, tools }) {
  const messages = [{ role: "user", content: userPrompt }];

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const response = await client.messages.create({
      model: "claude-sonnet-4-6",
      system: systemPrompt,
      tools: tools.map(t => t.spec),
      messages,
    });

    messages.push({ role: "assistant", content: response.content });

    if (response.stop_reason === "end_turn") return { messages, ... };

    if (response.stop_reason === "tool_use") {
      const toolResults = [];
      for (const block of response.content) {
        if (block.type !== "tool_use") continue;
        const tool = tools.find(t => t.spec.name === block.name);
        const result = await tool.impl(block.input, { shell });
        toolResults.push({
          type: "tool_result", tool_use_id: block.id, content: result,
        });
      }
      messages.push({ role: "user", content: toolResults });
      continue;
    }

    throw new Error(`Unexpected stop_reason: ${response.stop_reason}`);
  }

  throw new Error(`Hit MAX_ITERATIONS without end_turn`);
}
```

The interesting part isn't the loop itself — it's that `tool.impl` writes through `shell`, which is what makes the rollback story work. The loop is deliberately textbook so the demo value is in the composition, not in cleverness.

## The schema (CLAUDE.md)

The schema file is the most important content artifact in the repo. It defines page types, naming conventions, required sections, cross-reference style, conflict-handling rules, and what a "schema violation" means at the tool-implementation level.

Tool implementations in `tools.ts` validate inputs against the schema before writing. A `write_wiki_page` call with an unknown `frontmatter.type` throws — that throw bubbles up through the agent loop, out of `withMountedBucket`, and triggers `discard()`. The schema is what makes "schema violation = automatic rollback" a real property.

See [`CLAUDE.md`](./CLAUDE.md) for the v1 schema and how to customize it for your domain.

## What the user sees

Three surfaces, one of which (Obsidian) is what they use day-to-day.

- **Daily**: a digest URL in Slack. One click reads; one click opens the linked Obsidian pages.
- **Weekly**: open Obsidian, browse the graph, occasionally edit the schema or add feeds.
- **Quarterly**: review GitHub Actions run history, prune the snapshot history.

There's no custom UI. Building one would be in scope for v3 if a clear need surfaces; until then "the wiki is the UI" matches the minimal-demonstration framing.

## What the system does *not* do

A short list, kept here so future contributors don't drift in:

- **No vector search.** Retrieval happens via the wiki's own cross-references and a flat index page. Adding embeddings is an explicit signal you've outgrown the wiki pattern; revisit the architecture rather than bolting them on.
- **No web UI.** The digest is markdown accessible via presigned URL.
- **No multi-user write coordination.** v1 is single-writer. Multi-writer is v2 work and likely needs per-writer mount handles plus a merge step at flush time.
- **No real-time anything.** Daily ingest plus `queue.txt` for inter-run capture.
- **No staging-then-promote in user code.** agent-shell's flush replaces it. If you find yourself adding a `staging/<runId>/` prefix, that's a sign the design has drifted.
