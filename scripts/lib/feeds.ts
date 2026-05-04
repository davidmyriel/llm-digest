import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import Parser from "rss-parser";

export const DEFAULT_FEEDS_PATH = "config/feeds.txt";

export interface FeedItem {
  url: string;
  title: string;
  /** ISO 8601 if available, otherwise the raw `pubDate` string, otherwise empty. */
  publishedAt: string;
}

/** Subset of rss-parser's surface that this module relies on. */
export interface FeedFetcher {
  parseURL(url: string): Promise<{
    title?: string;
    items?: Array<{
      link?: string;
      title?: string;
      isoDate?: string;
      pubDate?: string;
    }>;
  }>;
}

export interface FetchAllOptions {
  /** Inject a fake parser for tests; default is a real `rss-parser`. */
  fetcher?: FeedFetcher;
  /** Retry attempts beyond the first try. Default 3 (so 4 attempts total). */
  retries?: number;
  /** Initial backoff between retries; doubles each attempt. Default 1000ms. */
  initialBackoffMs?: number;
  /** Where to log skip messages. Default `console.error`. */
  log?: (msg: string) => void;
}

const DEFAULT_RETRIES = 3;
const DEFAULT_BACKOFF_MS = 1000;

/**
 * Read `feeds.txt` and return non-empty, non-comment URLs (after trimming).
 * Lines starting with `#` after trim are comments; blank lines are skipped.
 */
export async function parseFeedsFile(path: string): Promise<string[]> {
  const content = await readFile(path, "utf-8");
  return content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
}

/**
 * Fetch every feed listed in `feedsFilePath` and return a flat list of items.
 * Transient failures retry with exponential backoff; feeds that fail every
 * attempt are skipped (logged once) — one bad feed never fails the run.
 */
export async function fetchAll(
  feedsFilePath: string,
  opts: FetchAllOptions = {},
): Promise<FeedItem[]> {
  const fetcher = opts.fetcher ?? (new Parser() as FeedFetcher);
  const retries = opts.retries ?? DEFAULT_RETRIES;
  const initialBackoffMs = opts.initialBackoffMs ?? DEFAULT_BACKOFF_MS;
  const log = opts.log ?? ((m) => console.error(m));

  const urls = await parseFeedsFile(feedsFilePath);
  const results = await Promise.all(
    urls.map((url) =>
      fetchOne(fetcher, url, { retries, initialBackoffMs, log }),
    ),
  );
  return results.flat();
}

async function fetchOne(
  fetcher: FeedFetcher,
  feedUrl: string,
  opts: { retries: number; initialBackoffMs: number; log: (m: string) => void },
): Promise<FeedItem[]> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= opts.retries; attempt++) {
    try {
      const feed = await fetcher.parseURL(feedUrl);
      return (feed.items ?? [])
        .map(toFeedItem)
        .filter((it): it is FeedItem => it !== null);
    } catch (e) {
      lastError = e;
      if (attempt < opts.retries) {
        await sleep(opts.initialBackoffMs * 2 ** attempt);
      }
    }
  }
  opts.log(
    `feeds: skipping ${feedUrl} after ${opts.retries + 1} attempts: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  );
  return [];
}

function toFeedItem(item: {
  link?: string;
  title?: string;
  isoDate?: string;
  pubDate?: string;
}): FeedItem | null {
  if (!item.link) return null;
  return {
    url: item.link,
    title: item.title ?? "",
    publishedAt: item.isoDate ?? item.pubDate ?? "",
  };
}
