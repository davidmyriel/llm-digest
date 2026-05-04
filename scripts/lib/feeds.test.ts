import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { fetchAll, type FeedFetcher, parseFeedsFile } from "./feeds";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = join(
    tmpdir(),
    `feeds-test-${Math.random().toString(36).slice(2)}`,
  );
  await mkdir(dir, { recursive: true });
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("parseFeedsFile", () => {
  it("returns non-empty, non-comment, trimmed lines", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "feeds.txt");
      await writeFile(
        path,
        [
          "# Vector search",
          "",
          "https://a.com/feed",
          "  https://b.com/feed  ",
          "# another comment",
          "",
          "https://c.com/feed",
        ].join("\n"),
      );
      expect(await parseFeedsFile(path)).toEqual([
        "https://a.com/feed",
        "https://b.com/feed",
        "https://c.com/feed",
      ]);
    });
  });

  it("treats leading-whitespace comments as comments", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "feeds.txt");
      await writeFile(path, "   # indented comment\nhttps://a.com/feed\n");
      expect(await parseFeedsFile(path)).toEqual(["https://a.com/feed"]);
    });
  });

  it("handles CRLF line endings", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "feeds.txt");
      await writeFile(path, "https://a.com/feed\r\nhttps://b.com/feed\r\n");
      expect(await parseFeedsFile(path)).toEqual([
        "https://a.com/feed",
        "https://b.com/feed",
      ]);
    });
  });
});

describe("fetchAll", () => {
  it("returns a flat list of items mapped from each feed (PLAN.md acceptance)", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "feeds.txt");
      await writeFile(path, "https://a.com/feed\nhttps://b.com/feed\n");

      const fetcher: FeedFetcher = {
        async parseURL(url) {
          if (url === "https://a.com/feed") {
            return {
              items: [
                {
                  link: "https://a.com/1",
                  title: "A1",
                  isoDate: "2026-05-01T00:00:00.000Z",
                },
                {
                  link: "https://a.com/2",
                  title: "A2",
                  pubDate: "Sun, 02 May 2026 00:00:00 GMT",
                },
              ],
            };
          }
          return {
            items: [
              {
                link: "https://b.com/1",
                title: "B1",
                isoDate: "2026-05-03T00:00:00.000Z",
              },
            ],
          };
        },
      };

      const items = await fetchAll(path, { fetcher, retries: 0 });
      expect(items).toEqual([
        {
          url: "https://a.com/1",
          title: "A1",
          publishedAt: "2026-05-01T00:00:00.000Z",
        },
        {
          url: "https://a.com/2",
          title: "A2",
          publishedAt: "Sun, 02 May 2026 00:00:00 GMT",
        },
        {
          url: "https://b.com/1",
          title: "B1",
          publishedAt: "2026-05-03T00:00:00.000Z",
        },
      ]);
    });
  });

  it("prefers isoDate over pubDate; falls back to empty string when both missing", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "feeds.txt");
      await writeFile(path, "https://a.com/feed\n");
      const fetcher: FeedFetcher = {
        async parseURL() {
          return {
            items: [
              { link: "https://a.com/1", title: "no dates" },
              {
                link: "https://a.com/2",
                title: "both",
                isoDate: "2026-05-01T00:00:00.000Z",
                pubDate: "Sun, 01 May 2026 00:00:00 GMT",
              },
            ],
          };
        },
      };
      const items = await fetchAll(path, { fetcher, retries: 0 });
      expect(items.map((i) => i.publishedAt)).toEqual([
        "",
        "2026-05-01T00:00:00.000Z",
      ]);
    });
  });

  it("skips items missing a link (can't dedupe or ingest without one)", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "feeds.txt");
      await writeFile(path, "https://a.com/feed\n");
      const fetcher: FeedFetcher = {
        async parseURL() {
          return {
            items: [
              { title: "no link" },
              { link: "https://a.com/1", title: "ok" },
            ],
          };
        },
      };
      const items = await fetchAll(path, { fetcher, retries: 0 });
      expect(items.map((i) => i.url)).toEqual(["https://a.com/1"]);
    });
  });

  it("retries transient failures and recovers", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "feeds.txt");
      await writeFile(path, "https://flaky.com/feed\n");

      let attempts = 0;
      const fetcher: FeedFetcher = {
        async parseURL() {
          attempts++;
          if (attempts < 3) throw new Error("transient");
          return {
            items: [{ link: "https://flaky.com/1", title: "ok" }],
          };
        },
      };

      const items = await fetchAll(path, {
        fetcher,
        retries: 3,
        initialBackoffMs: 1,
      });
      expect(attempts).toBe(3);
      expect(items.map((i) => i.url)).toEqual(["https://flaky.com/1"]);
    });
  });

  it("skips feeds that fail every retry, logs once, doesn't fail the run", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "feeds.txt");
      await writeFile(
        path,
        "https://broken.com/feed\nhttps://ok.com/feed\n",
      );

      const fetcher: FeedFetcher = {
        async parseURL(url) {
          if (url === "https://broken.com/feed") {
            throw new Error("permanent");
          }
          return { items: [{ link: "https://ok.com/1", title: "ok" }] };
        },
      };

      const log = vi.fn();
      const items = await fetchAll(path, {
        fetcher,
        retries: 2,
        initialBackoffMs: 1,
        log,
      });
      expect(items.map((i) => i.url)).toEqual(["https://ok.com/1"]);
      expect(log).toHaveBeenCalledOnce();
      expect(log.mock.calls[0]?.[0]).toContain("broken.com");
      expect(log.mock.calls[0]?.[0]).toContain("3 attempts");
    });
  });

  it("returns empty when feeds.txt has only comments and blanks", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "feeds.txt");
      await writeFile(path, "# nothing here\n\n# another\n");
      const fetcher: FeedFetcher = {
        async parseURL() {
          return { items: [] };
        },
      };
      expect(await fetchAll(path, { fetcher, retries: 0 })).toEqual([]);
    });
  });
});
