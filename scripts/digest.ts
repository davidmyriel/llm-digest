/**
 * Weekly roll-up — reads the last 7 daily digests from the bucket, calls
 * Claude (one-shot, no agent loop, no tools) to synthesize a weekly summary,
 * writes it to `wiki/digest/weekly-<YYYY-MM-DD>.md`, presigns the URL, posts
 * to Slack.
 *
 * No agent-shell here: this is a single output computed from existing
 * inputs, written atomically by the Tigris SDK's `put`. The atomicity story
 * the daily ingest needs (a *batch* of writes either all-or-nothing) doesn't
 * apply to a single object.
 */
import Anthropic from "@anthropic-ai/sdk";
import * as sdk from "@tigrisdata/storage";
import { z } from "zod";
import { postToSlack } from "./lib/share";
import { presign } from "./lib/storage";

const PRESIGN_EXPIRY_SEC = 30 * 86400;
const DAYS_TO_ROLL_UP = 7;

const Env = z.object({
  TIGRIS_STORAGE_ACCESS_KEY_ID: z.string().min(1),
  TIGRIS_STORAGE_SECRET_ACCESS_KEY: z.string().min(1),
  TIGRIS_STORAGE_BUCKET: z.string().min(1),
  ANTHROPIC_API_KEY: z.string().min(1),
  SLACK_WEBHOOK_URL: z.string().url().optional(),
});

// ─────────────────────────────────────────────────────────────────────
// Pure helpers
// ─────────────────────────────────────────────────────────────────────

export function isoDate(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** The N dates strictly preceding `today`, oldest first. */
export function lastNDates(today: string, n: number): string[] {
  const out: string[] = [];
  const base = new Date(`${today}T00:00:00Z`).getTime();
  for (let i = n; i >= 1; i--) {
    out.push(new Date(base - i * 86_400_000).toISOString().slice(0, 10));
  }
  return out;
}

export interface DailyDigest {
  date: string;
  body: string;
}

export function buildWeeklyPrompt(
  weekEnding: string,
  digests: readonly DailyDigest[],
): string {
  const sections = digests
    .map((d) => `## ${d.date}\n\n${d.body.trim()}`)
    .join("\n\n---\n\n");
  return [
    `You are summarizing a week of daily-ingest digests for a personal wiki.`,
    `The week ending ${weekEnding} produced these daily digests:`,
    "",
    sections,
    "",
    `Write a single weekly digest in markdown with these sections:`,
    `- A top-level heading "# Weekly digest — week ending ${weekEnding}"`,
    `- A 2-3 sentence overview of the week's themes`,
    `- "## Major updates" — newly-created or substantially-changed pages`,
    `- "## Cross-week patterns" — recurring topics, ongoing developments`,
    `- "## Recommended reads" — top 1-3 sources from the week`,
    "",
    `Write only the markdown body — no preamble.`,
  ].join("\n");
}

// ─────────────────────────────────────────────────────────────────────
// Bucket I/O
// ─────────────────────────────────────────────────────────────────────

/**
 * Read each `wiki/digest/<date>.md` that exists. Skips dates where the
 * digest is missing (the workflow may have been off, or a run failed
 * cleanly with no new URLs). Returns oldest-first.
 */
async function readDailyDigests(
  dates: readonly string[],
): Promise<DailyDigest[]> {
  const results: DailyDigest[] = [];
  for (const date of dates) {
    const path = `wiki/digest/${date}.md`;
    const head = await sdk.head(path);
    if (head.error) {
      throw new Error(`head ${path} failed: ${head.error.message}`);
    }
    if (head.data === undefined) continue;
    const get = await sdk.get(path, "string");
    if (get.error) {
      throw new Error(`get ${path} failed: ${get.error.message}`);
    }
    results.push({ date, body: get.data });
  }
  return results;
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

export async function main(): Promise<void> {
  const env = Env.parse(process.env);
  const today = isoDate();
  emit({ event: "weekly.start", date: today });
  progress(`weekly roll-up for week ending ${today}`);

  const dates = lastNDates(today, DAYS_TO_ROLL_UP);
  const digests = await readDailyDigests(dates);
  progress(`found ${digests.length} of ${dates.length} daily digests`);

  if (digests.length === 0) {
    emit({ event: "weekly.noop", reason: "no daily digests in window" });
    progress("nothing to roll up; exiting");
    return;
  }

  const userPrompt = buildWeeklyPrompt(today, digests);
  const client = new Anthropic();
  const response = await client.messages.create({
    model: "claude-sonnet-4-6",
    max_tokens: 4096,
    temperature: 0,
    messages: [{ role: "user", content: userPrompt }],
  });

  const summary = response.content
    .filter(
      (block): block is Anthropic.TextBlock => block.type === "text",
    )
    .map((block) => block.text)
    .join("\n");

  if (summary.trim().length === 0) {
    throw new Error("model returned an empty response");
  }

  const weeklyPath = `wiki/digest/weekly-${today}.md`;
  const put = await sdk.put(weeklyPath, summary, {
    contentType: "text/markdown",
    allowOverwrite: true,
  });
  if (put.error) {
    throw new Error(
      `failed to write ${weeklyPath}: ${put.error.message}`,
    );
  }
  progress(`wrote ${weeklyPath} (${summary.length} bytes)`);

  const url = await presign(weeklyPath, PRESIGN_EXPIRY_SEC);
  emit({ event: "weekly.presigned", weeklyPath, url });

  if (env.SLACK_WEBHOOK_URL) {
    await postToSlack(
      env.SLACK_WEBHOOK_URL,
      `*llm-digest weekly — week ending ${today}* (${digests.length} daily digest${digests.length === 1 ? "" : "s"} rolled up). Read: ${url}`,
    );
    emit({ event: "weekly.notified", channel: "slack" });
    progress("posted to Slack");
  } else {
    progress("SLACK_WEBHOOK_URL not set; skipping notification");
  }

  emit({
    event: "weekly.done",
    weeklyPath,
    url,
    dailyCount: digests.length,
  });
}
