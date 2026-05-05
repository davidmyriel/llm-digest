# Adding feeds

`config/feeds.txt` is the input side of the daily ingest. One URL per line; lines starting with `#` are comments. The example file at `config/feeds.example.txt` has good defaults for the vector-search domain.

## Finding RSS URLs

Most sites still publish RSS even if they don't advertise it. In order of how reliably they work:

1. **Check the page source for `application/rss+xml` or `application/atom+xml`**. Right-click → View Source, search for `rss` or `atom`. The `<link rel="alternate" ... href="...">` tag usually has the feed URL.
2. **Try the conventional paths**: `/feed`, `/rss`, `/rss.xml`, `/feed.xml`, `/atom.xml`, `/index.xml`. These hit on a surprising fraction of sites.
3. **Look for a "Subscribe" page**. Independent blogs often have a dedicated page explaining how to follow them; it usually links to the feed.
4. **Search**: `<sitename> rss` on a search engine. Aggregators like FeedBurner sometimes host the feed even when the site doesn't.

Once you find a feed, add the URL to `config/feeds.txt`, commit, push. The next daily run picks it up.

## Source-specific tips

**arXiv.** Per-category feeds at `http://export.arxiv.org/rss/<category>` (e.g., `cs.IR` for information retrieval, `cs.LG` for machine learning, `cs.CL` for NLP). Each feed publishes new submissions in that category daily. Be selective — `cs.LG` alone is hundreds of papers per day.

**Hacker News.** [hnrss.org](https://hnrss.org) gives keyword-filtered feeds, e.g., `https://hnrss.org/newest?q=vector+search`. Much better than the firehose `https://news.ycombinator.com/rss`.

**Substack and other newsletters.** Many publish RSS at `<their-domain>/feed`. If they don't, [Kill the Newsletter](https://kill-the-newsletter.com) gives you an email-to-RSS bridge: subscribe with a generated address, get a feed URL.

**GitHub repos.** A repo's commits or releases feed: `https://github.com/<owner>/<repo>/commits/<branch>.atom`, `https://github.com/<owner>/<repo>/releases.atom`. Useful for tracking moving libraries.

**YouTube channels.** `https://www.youtube.com/feeds/videos.xml?channel_id=<id>`. Channel ID is in the URL of the channel's "About" page.

## When there's no RSS

A few options, in order of effort:

1. **Email-to-RSS via Kill the Newsletter** (above). Best for newsletters and announcement lists.
2. **RSS-bridge or rss.app**: services that scrape pages and emit RSS. Fragile (the source's HTML can change), but they work.
3. **Twitter/Mastodon proxies**: Nitter or Mastodon's per-account `.rss` URLs. Useful for following a small number of accounts.
4. **Manual queue.txt**: drop the URL into `queue.txt` in the bucket between scheduled runs. The next ingest picks it up alongside that day's RSS.

## Tuning feed count

The agent loop has a 30-minute timeout (set in `daily-ingest.yml`) and a 50-iteration runaway-safety cap. Each new URL takes a few iterations to process: `fetch_url` → `write_source` → `write_wiki_page` (one or more). At sustained capacity, expect ~10-15 URLs per run.

Start with 5–10 feeds for the first week. As you see how the agent handles your domain, expand. Aggregator feeds (HN, arXiv) can produce dozens of items per day — that's usually too many; filter by keyword or category at the source.

If you want more URLs than the timeout supports, the right fix is splitting into multiple workflows (e.g., one per category, on different cron times) rather than raising the timeout. Each workflow gets its own snapshot, its own staging-via-buffer, its own digest.

## Testing a feed before committing

Before adding a feed to `config/feeds.txt`, verify it parses:

```bash
curl -sf <feed-url> | head -50
```

You should see XML with `<rss>` or `<feed>` and at least a few `<item>` or `<entry>` blocks. If the response is HTML, the URL is wrong. If it's XML but empty, the feed is dead.

For deeper verification (parsing what `rss-parser` will see), run the smoke test in `scripts/lib/feeds.test.ts` against the URL — adapt the fixture path to point at your file.

## What next

- [`06-snapshot-and-rollback.md`](./06-snapshot-and-rollback.md) — what to do when a feed delivers something the agent can't handle.
- [`08-anatomy-of-the-loop.md`](./08-anatomy-of-the-loop.md) — how the URL list flows through the agent loop.
