# Quickstart

Goal: working `llm-digest` with a daily ingest delivering a digest URL to your channel of choice. Should take 20–30 minutes if you already have a Tigris account and an Anthropic API key.

## Prerequisites

- A GitHub account.
- A [Tigris](https://www.tigrisdata.com) account with at least one bucket (free tier is fine for personal use).
- An [Anthropic](https://console.anthropic.com) API key with budget for daily ingest (single-digit dollars/month at this volume).
- A Slack incoming webhook URL. (v1 ships Slack-only; the `notify.yml` schema is multi-channel for v2 but only the Slack path is implemented.)

## 1. Fork and clone

Fork this repo to your account. Clone it locally.

## 2. Create a Tigris bucket

In the Tigris console, create a private bucket called `llm-digest` (or whatever you want — you'll wire the name into secrets in step 4).

Generate an access key with read/write permission on this bucket. Note the access key ID and secret.

## 3. Configure feeds

Copy the example feeds file and edit it for your interests:

```bash
cp config/feeds.example.txt config/feeds.txt
```

Edit `config/feeds.txt` to list the RSS/Atom URLs you want to follow. Start with 5–10; you can grow it later. See [`05-adding-feeds.md`](./05-adding-feeds.md) for tips on finding feeds.

(`config/notify.example.yml` exists as a v2-readiness artifact for multi-channel delivery. **v1 doesn't read it** — Slack delivery is wired up via the `SLACK_WEBHOOK_URL` GitHub secret you'll set in step 4. You don't need to copy or edit `notify.yml`.)

## 4. Set GitHub secrets

In your repo's Settings → Secrets and variables → Actions, add these:

Required (v1):
- `ANTHROPIC_API_KEY`
- `TIGRIS_STORAGE_ACCESS_KEY_ID`
- `TIGRIS_STORAGE_SECRET_ACCESS_KEY`
- `TIGRIS_STORAGE_BUCKET` (the bucket name from step 2)
- `SLACK_WEBHOOK_URL`

(`DISCORD_WEBHOOK_URL`, `SMTP_*`, and `WEBHOOK_URL` are reserved for v2 multi-channel delivery; v1 doesn't read them.)

## 5. Customize the schema (optional but recommended)

Open `CLAUDE.md`. The v1 file is a domain-agnostic skeleton. Edit it to fit what you're actually tracking. Specifically:

- Replace example entity types and concept categories with the ones that fit your subject.
- Add domain-specific page sections (e.g., for "vector search news," add `Benchmark results` to the entity-page schema).
- Tighten or relax the per-page-type frontmatter validators in `scripts/lib/tools.ts` to match how strict you want `write_wiki_page` to be — a stricter validator throws on more inputs, which means more runs roll back cleanly instead of landing partial wikis.

The schema is the single biggest determinant of wiki quality. Spend 15–20 minutes here. See [`docs/04-customizing-schema.md`](./04-customizing-schema.md) for worked examples.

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

- [`02-tigris-setup.md`](./02-tigris-setup.md) — bucket creation details, access-key scoping.
- [`03-github-secrets.md`](./03-github-secrets.md) — the five secrets, fully spelled out.
- [`04-customizing-schema.md`](./04-customizing-schema.md) — editing `CLAUDE.md` for your domain, with worked examples.
- [`05-adding-feeds.md`](./05-adding-feeds.md) — finding RSS feeds for sites that don't advertise them.
- [`06-snapshot-and-rollback.md`](./06-snapshot-and-rollback.md) — what to do if a run goes wrong.
- [`07-sharing-digests.md`](./07-sharing-digests.md) — presigned URL behavior, expiry, security.
- [`08-anatomy-of-the-loop.md`](./08-anatomy-of-the-loop.md) — code walkthrough of how `@tigrisdata/storage`, `@tigrisdata/agent-shell`, and the SDK agent loop compose. The document the project rule cares about most.

## Troubleshooting

If the daily-ingest workflow fails on its first run, check, in order:

1. **Secrets** — are all five required secrets set, exactly named as in step 4?
2. **Bucket permissions** — does the access key actually have read/write on the bucket?
3. **API quota** — does the Anthropic API key have budget?
4. **Feed URLs** — are the URLs in `feeds.txt` valid? Try `curl` on each.
5. **Schema** — does your `CLAUDE.md` match the frontmatter validators in `scripts/lib/tools.ts`? Mismatch will cause `write_wiki_page` to throw on every page.

If a tool throws and the run aborts on its first attempt, that's expected on a near-empty wiki where the first ingest can produce malformed-frontmatter outputs as the agent learns the schema. The bucket is left unchanged (agent-shell discards the buffer). Loosen the validators temporarily during the seeding period, or accept the abort and re-run with a smaller feed set so the agent has fewer simultaneous decisions.
