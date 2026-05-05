/**
 * Daily ingest — the main job GitHub Actions runs.
 *
 * Flow (per PLAN.md Step 9):
 *
 *   1. read state.json
 *   2. fetch RSS feeds + read queue.txt; dedupe → newUrls
 *   3. snapshot bucket (daily history; not the same-run rollback)
 *   4. inside withMountedBucket(async (shell) => {
 *        - runAgent({ shell, systemPrompt: CLAUDE.md, userPrompt, tools })
 *        - assert end_turn + digest file present, else throw
 *      })
 *      ↑ flush on clean return, discard on throw — agent-shell does both.
 *   5. update state.json (direct SDK; bypasses shell)
 *   6. clear queue.txt (direct SDK; idempotent)
 *   7. presign digest URL → POST to Slack
 *
 * config/notify.yml is intentionally NOT parsed in v1. It's a v2-readiness
 * artifact for multi-channel delivery; v1 reads SLACK_WEBHOOK_URL from env
 * directly. See project_v1_scope.md memory.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import * as sdk from "@tigrisdata/storage";
import { runAgent } from "./lib/agent-loop";
import { DEFAULT_FEEDS_PATH, fetchAll } from "./lib/feeds";
import { postToSlack } from "./lib/share";
import { withMountedBucket } from "./lib/shell";
import {
  dedupe,
  MAX_INGESTED_URLS,
  read as readState,
  type State,
  write as writeState,
} from "./lib/state";
import { presign, snapshot } from "./lib/storage";
import { tools } from "./lib/tools";

const QUEUE_PATH = "queue.txt";
const PRESIGN_EXPIRY_SEC = 30 * 86400;

const Env = z.object({
  TIGRIS_STORAGE_ACCESS_KEY_ID: z.string().min(1),
  TIGRIS_STORAGE_SECRET_ACCESS_KEY: z.string().min(1),
  TIGRIS_STORAGE_BUCKET: z.string().min(1),
  ANTHROPIC_API_KEY: z.string().min(1),
  SLACK_WEBHOOK_URL: z.string().url().optional(),
});

// ─────────────────────────────────────────────────────────────────────
// Pure helpers (testable without I/O)
// ─────────────────────────────────────────────────────────────────────

export function isoDate(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function generateRunId(now: Date = new Date()): string {
  const ts = now.toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const uuid = randomUUID().replace(/-/g, "").slice(0, 8);
  return `${ts}-${uuid}`;
}

/**
 * Build the user prompt for the agent loop. CLAUDE.md (the system prompt)
 * defines the schema; this prompt names today's date and URLs and reminds
 * the model what the workflow is.
 */
export function buildUserPrompt(date: string, urls: string[]): string {
  const urlList = urls.map((u) => `- ${u}`).join("\n");
  return [
    `Today's date is ${date}.`,
    "",
    `New URLs to ingest (${urls.length}):`,
    urlList,
    "",
    "For each URL: call fetch_url to get the page; call write_source to save a cleaned-up copy under sources/articles/<date>-<slug>.md; then update the wiki via write_wiki_page following the CLAUDE.md schema. If a fact contradicts an existing page, surface the contradiction explicitly per CLAUDE.md's conflict-handling rules.",
    "",
    `When you've finished ingesting all URLs, call save_digest with date=${date} and a body that follows the CLAUDE.md digest schema.`,
  ].join("\n");
}

export function formatSlackMessage(
  date: string,
  digestUrl: string,
  newUrlsCount: number,
): string {
  return `*llm-digest ${date}* — ${newUrlsCount} new ${
    newUrlsCount === 1 ? "source" : "sources"
  } ingested. Read: ${digestUrl}`;
}

// ─────────────────────────────────────────────────────────────────────
// Bucket I/O helpers
// ─────────────────────────────────────────────────────────────────────

/**
 * Read queue.txt from the bucket. Returns the non-empty, non-comment URLs;
 * an empty array if the file doesn't exist.
 */
async function readQueue(): Promise<string[]> {
  const head = await sdk.head(QUEUE_PATH);
  if (head.error) {
    throw new Error(`queue.txt head failed: ${head.error.message}`);
  }
  if (head.data === undefined) return [];

  const result = await sdk.get(QUEUE_PATH, "string");
  if (result.error) {
    throw new Error(`queue.txt get failed: ${result.error.message}`);
  }
  return result.data
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
}

/** Truncate queue.txt after a successful run. */
async function clearQueue(): Promise<void> {
  const result = await sdk.put(QUEUE_PATH, "", {
    contentType: "text/plain",
    allowOverwrite: true,
  });
  if (result.error) {
    throw new Error(`queue.txt clear failed: ${result.error.message}`);
  }
}

// ─────────────────────────────────────────────────────────────────────
// Logging
// ─────────────────────────────────────────────────────────────────────

function emit(event: Record<string, unknown>): void {
  process.stdout.write(
    `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`,
  );
}

function progress(msg: string): void {
  process.stderr.write(`[${new Date().toISOString()}] ${msg}\n`);
}

// ─────────────────────────────────────────────────────────────────────
// Main
// ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const env = Env.parse(process.env);
  const today = isoDate();
  const runId = generateRunId();
  emit({ event: "ingest.start", runId, date: today });
  progress(`runId=${runId} starting ingest for ${today}`);

  // Step 2-3: discover URLs.
  const state: State = await readState();
  const feedItems = await fetchAll(DEFAULT_FEEDS_PATH);
  const queueUrls = await readQueue();
  const candidates = [...feedItems.map((item) => item.url), ...queueUrls];
  const newUrls = dedupe(state, candidates);
  progress(
    `feeds=${feedItems.length} queue=${queueUrls.length} candidates=${candidates.length} new=${newUrls.length}`,
  );

  if (newUrls.length === 0) {
    emit({ event: "ingest.noop", reason: "no new URLs", runId, date: today });
    progress("no new URLs; exiting clean");
    return;
  }

  // Step 4: snapshot for daily history.
  const snap = await snapshot(
    env.TIGRIS_STORAGE_BUCKET,
    `pre-ingest-${runId}`,
  );
  emit({
    event: "ingest.snapshot",
    runId,
    snapshotVersion: snap.snapshotVersion,
  });
  progress(`snapshot ${snap.snapshotVersion}`);

  // Step 5-6: agent loop inside withMountedBucket. Throws → discard → bucket
  // unchanged. Clean return → flush → atomic promote.
  const claudeMd = await readFile("CLAUDE.md", "utf-8");
  const userPrompt = buildUserPrompt(today, newUrls);

  const agentResult = await withMountedBucket(async (shell) => {
    const result = await runAgent({
      shell,
      systemPrompt: claudeMd,
      userPrompt,
      tools,
    });

    if (result.stopReason !== "end_turn") {
      throw new Error(
        `agent stopped with stop_reason=${result.stopReason} (expected end_turn)`,
      );
    }

    const digestPath = `wiki/digest/${today}.md`;
    if (!(await shell.exists(digestPath))) {
      throw new Error(`agent did not save digest to ${digestPath}`);
    }
    return result;
  });

  emit({
    event: "ingest.flushed",
    runId,
    iterations: agentResult.iterations,
    inputTokens: agentResult.totalTokens.input,
    outputTokens: agentResult.totalTokens.output,
  });
  progress(
    `agent done; iterations=${agentResult.iterations} in=${agentResult.totalTokens.input} out=${agentResult.totalTokens.output}`,
  );

  // Step 7: state update + queue clear (both via direct SDK).
  const now = new Date().toISOString();
  const updatedState: State = {
    ingestedUrls: [...state.ingestedUrls, ...newUrls].slice(
      -MAX_INGESTED_URLS,
    ),
    lastRunAt: now,
    lastRunStatus: "ok",
    snapshots: [
      ...state.snapshots,
      { name: `pre-ingest-${runId}`, createdAt: now },
    ],
  };
  await writeState(updatedState);
  await clearQueue();
  progress("state updated, queue cleared");

  // Step 7: presign + Slack.
  const digestPath = `wiki/digest/${today}.md`;
  const digestUrl = await presign(digestPath, PRESIGN_EXPIRY_SEC);
  emit({ event: "ingest.presigned", runId, digestPath, digestUrl });
  progress(`digest URL: ${digestUrl}`);

  if (env.SLACK_WEBHOOK_URL) {
    await postToSlack(
      env.SLACK_WEBHOOK_URL,
      formatSlackMessage(today, digestUrl, newUrls.length),
    );
    emit({ event: "ingest.notified", runId, channel: "slack" });
    progress("posted to Slack");
  } else {
    progress("SLACK_WEBHOOK_URL not set; skipping Slack notification");
  }

  emit({
    event: "ingest.done",
    runId,
    newUrlsCount: newUrls.length,
    digestUrl,
  });
}

// Run as a script (npm run start ingest / tsx scripts/ingest.ts), but
// not when imported by tests.
const isMain =
  import.meta.url === `file://${process.argv[1]}` ||
  import.meta.url.endsWith("/ingest.ts") &&
    process.argv[1]?.endsWith("ingest.ts");

if (isMain) {
  main().catch((e) => {
    emit({
      event: "ingest.failed",
      error: e instanceof Error ? e.message : String(e),
    });
    process.stderr.write(
      `ingest failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`,
    );
    process.exit(1);
  });
}
