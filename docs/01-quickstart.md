# Quickstart

Goal: working `llm-digest` with a daily ingest delivering a digest URL to your channel of choice. Should take 20–30 minutes if you already have a Tigris account and an Anthropic API key.

## Prerequisites

- A GitHub account.
- A [Tigris](https://www.tigrisdata.com) account with at least one bucket (free tier is fine for personal use).
- An [Anthropic](https://console.anthropic.com) API key with budget for daily ingest (single-digit dollars/month at this volume).
- A notification channel: a Slack incoming webhook, Discord webhook, or SMTP credentials. Pick one.

## 1. Fork and clone

Fork this repo to your account. Clone it locally.

## 2. Create a Tigris bucket

In the Tigris console, create a private bucket called `llm-digest` (or whatever you want — you'll wire the name into secrets in step 4).

Generate an access key with read/write permission on this bucket. Note the access key ID and secret.

## 3. Configure feeds and notifications

Copy the example configs and edit them for your setup:

```bash
cp config/feeds.example.txt config/feeds.txt
cp config/notify.example.yml config/notify.yml
```

Edit `config/feeds.txt` to list the RSS/Atom URLs you want to follow. Start with 5–10; you can grow it later.

Edit `config/notify.yml`. Enable exactly the channels you'll use. Each enabled channel needs the corresponding secret set in step 4.

## 4. Set GitHub secrets

In your repo's Settings → Secrets and variables → Actions, add these:

Required:
- `ANTHROPIC_API_KEY`
- `TIGRIS_STORAGE_ACCESS_KEY_ID`
- `TIGRIS_STORAGE_SECRET_ACCESS_KEY`
- `TIGRIS_STORAGE_BUCKET` (the bucket name from step 2)

Conditional, only if you enabled the channel in `notify.yml`:
- `SLACK_WEBHOOK_URL`
- `DISCORD_WEBHOOK_URL`
- `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`
- `WEBHOOK_URL`

## 5. Customize the schema (optional but recommended)

Open `CLAUDE.md`. The v1 file is a domain-agnostic skeleton. Edit it to fit what you're actually tracking. Specifically:

- Replace example entity types and concept categories with the ones that fit your subject.
- Add domain-specific page sections (e.g., for "vector search news," add `Benchmark results` to the entity-page schema).
- Tighten or relax the lint thresholds based on how strict you want the run-abort behavior to be — critical lint issues cause the run to exit without writing to the bucket.

The schema is the single biggest determinant of wiki quality. Spend 15–20 minutes here.

## 6. Run it

Push to GitHub. The `daily-ingest` workflow will fire on the next 07:00 UTC. To run it now without waiting:

GitHub → Actions → daily-ingest → Run workflow.

Watch the logs. The first run takes longer because it's seeding the wiki. Subsequent runs are 1–5 minutes typical.

## 7. Read the digest

When the run completes, you'll receive a presigned URL in your notification channel. Click through to read the digest in your browser.

## 8. Set up the local read interface (optional)

For browsing the full wiki rather than just the digest, sync the bucket to a local folder and point Obsidian at it.

```bash
# One-time setup with rclone:
rclone config  # add a Tigris remote (S3-compatible, see docs/02-tigris-setup.md)
rclone mount tigris:llm-digest ~/llm-digest --vfs-cache-mode writes
```

Open Obsidian, "Open folder as vault," select `~/llm-digest`. You're set.

## What's next

- `docs/04-customizing-schema.md` — how to evolve `CLAUDE.md` over time.
- `docs/05-adding-feeds.md` — finding RSS feeds for sites that don't advertise them.
- `docs/06-snapshot-and-rollback.md` — what to do if a run goes wrong.
- `docs/08-schema-experiments.md` — when (rarely) to use the experiment workflow.

## Troubleshooting

If the daily-ingest workflow fails on its first run, check, in order:

1. **Secrets** — are all four required secrets set, exactly named as in step 4?
2. **Bucket permissions** — does the access key actually have read/write on the bucket?
3. **API quota** — does the Anthropic API key have budget?
4. **Feed URLs** — are the URLs in `feeds.txt` valid? Try `curl` on each.
5. **Schema** — did you accidentally introduce an invalid section name in `CLAUDE.md`?

If lint fails and the run aborts on its first attempt, that's normal — it can happen on a near-empty wiki where the first ingest produces "orphan pages" by definition. The bucket is left unchanged (the run skipped `flush()`). Reduce the strictness of orphan checking in `CLAUDE.md` for the seeding period, or accept the abort and re-run with a slightly different feed set.
