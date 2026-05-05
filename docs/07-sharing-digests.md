# Sharing digests

The daily digest at `wiki/digest/<YYYY-MM-DD>.md` is the user-facing artifact of `llm-digest`. The default delivery is a **presigned URL** — a time-limited link anyone with it can use to fetch the file, no Tigris account or auth needed on the recipient's side.

## How it works

`scripts/ingest.ts` ends each successful run with:

```ts
const digestUrl = await presign(`wiki/digest/${today}.md`, 30 * 86400);
await postToSlack(env.SLACK_WEBHOOK_URL, formatSlackMessage(today, digestUrl, count));
```

`presign` calls Tigris's `getPresignedUrl` (HTTP method: `GET`, `expiresIn: 30 * 86400` seconds = 30 days). The result is a long URL of the form `https://t3.storage.dev/<bucket>/wiki/digest/2026-05-04.md?X-Amz-Algorithm=...&X-Amz-Signature=...&X-Amz-Expires=2592000`. The signature embeds the bucket, path, expiry, and a hash. Tigris validates the signature on every fetch.

While the URL is valid, anyone with it can read the file. After expiry, the same URL returns `403 Forbidden` from Tigris.

## Default expiry

**30 days.** Encoded at `PRESIGN_EXPIRY_SEC = 30 * 86400` in `scripts/ingest.ts`. Reasonable for a personal-use digest delivered to Slack — you'll have read it within a month or it wasn't important.

## Customizing expiry

Edit `PRESIGN_EXPIRY_SEC` in `scripts/ingest.ts`. Some options:

- **24 hours (`86400`)**: tightest. The digest URL in your Slack history stops working tomorrow, so anyone scrolling old messages can't accidentally read content they shouldn't.
- **1 hour (`3600`)**: read-it-now. Fine if you read the digest the day it lands; fragile if you sometimes batch.
- **365 days (`365 * 86400`)**: ~Tigris's max for presigned URLs (varies; check current limits). Useful if you want digest URLs to remain shareable for a year.

There's no v1 mechanism to *re-presign* an existing digest after expiry. If you want a fresh URL for an old digest, run this at a Node REPL with the env vars set:

```ts
import { presign } from "./scripts/lib/storage.ts";
const url = await presign("wiki/digest/2026-05-04.md", 30 * 86400);
console.log(url);
```

## Security caveats

**Anyone with the URL can read the file until expiry.** That includes:

- Anyone you forwarded the Slack message to.
- Anyone with access to your Slack channel's message history.
- Search engines, if a URL leaks into a publicly-indexed page.
- Logs and monitoring systems that capture HTTP request strings.

For personal-use digests this is usually fine — the channel is private, the audience is you. If your wiki contains anything you wouldn't be comfortable being world-readable for the expiry window, two mitigations:

1. **Shorter expiry**: 24 hours instead of 30 days. Reduces the leak window proportionally.
2. **Don't include sensitive content in the wiki at all**. Treat the wiki as world-readable-for-30-days at all times. Sensitive notes go elsewhere.

## What about the wiki itself?

The wiki — the contents under `wiki/` — is **not** delivered via presigned URL. The bucket is private; the only way to read the wiki end-to-end is via Tigris credentials.

For day-to-day reading, mirror the bucket to your laptop:

```bash
# rclone (recommended — keeps the local copy in sync)
rclone mount tigris:llm-digest ~/llm-digest --vfs-cache-mode writes

# or aws s3 sync (one-shot)
aws s3 sync s3://llm-digest ~/llm-digest --endpoint-url https://t3.storage.dev
```

Then point Obsidian at `~/llm-digest` and read the wiki as a normal vault. The presigned URLs are just for the digest summary that lands in Slack — full wiki access stays bucket-credentialed.

## Sharing with someone else

Two patterns:

1. **Forward the Slack message**. The recipient gets the URL, reads the digest. Once expired, they can't re-read.
2. **Send them a fresh presigned URL** generated as above with whatever expiry you want.

For long-term sharing (collaborator who needs ongoing access), don't share URLs — share the bucket. Tigris IAM lets you scope a separate read-only access key for a specific reader. They can `rclone mount` from their side.

## What next

- [`08-anatomy-of-the-loop.md`](./08-anatomy-of-the-loop.md) — the demo's centerpiece: a code walkthrough of how the agent loop, agent-shell, and Tigris compose.
