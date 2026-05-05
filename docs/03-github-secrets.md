# GitHub secrets

Five required, plus one optional, plus four reserved for v2 (which v1 doesn't read).

## Where to add them

Your repo → **Settings** → **Secrets and variables** → **Actions** → **New repository secret**.

Each secret is added by name + value. GitHub never shows the value again after you save — that's by design.

## Required (v1)

| Name | What it is | Where it comes from |
|---|---|---|
| `ANTHROPIC_API_KEY` | The key the agent loop uses for `messages.create`. | [console.anthropic.com](https://console.anthropic.com) → API Keys. |
| `TIGRIS_STORAGE_ACCESS_KEY_ID` | Tigris access key ID. | [`02-tigris-setup.md`](./02-tigris-setup.md) step 3. |
| `TIGRIS_STORAGE_SECRET_ACCESS_KEY` | Tigris secret access key (paired with the ID above). | Same place. |
| `TIGRIS_STORAGE_BUCKET` | The bucket name from step 2 of Tigris setup. | The literal name (e.g., `llm-digest`), not a URL. |
| `SLACK_WEBHOOK_URL` | Where the digest URL gets posted. | [Slack: incoming webhooks](https://api.slack.com/messaging/webhooks). |

That's it for v1. With these five set, both `daily-ingest.yml` and `weekly-digest.yml` will run successfully.

## Optional

| Name | What it does |
|---|---|
| `TIGRIS_STORAGE_ENDPOINT` | Override the default `https://t3.storage.dev`. Set this if you're on a self-hosted Tigris or a non-default region; otherwise leave it unset. |

## Reserved for v2 — DO NOT need to set in v1

| Name | What it would be for |
|---|---|
| `DISCORD_WEBHOOK_URL` | Discord channel delivery. |
| `SMTP_HOST` / `SMTP_USER` / `SMTP_PASS` | Email delivery. |
| `WEBHOOK_URL` | Generic JSON POST. |

The `notify.yml` schema is multi-channel, but `scripts/lib/share.ts` only implements the Slack path in v1. v1 reads exactly the five required secrets above and ignores everything else.

## Common mistakes

- **Trailing whitespace or quotes**. GitHub stores the value verbatim. Don't paste `"abc..."` with quotes — paste just `abc...`.
- **Wrong scope**. The webhook URL above must be a *Slack* webhook, not a generic webhook URL pointing at your own server. The Slack POST shape is `{ "text": "..." }` and the URL pattern is `https://hooks.slack.com/services/T.../B.../...`.
- **Bucket name vs. URL**. `TIGRIS_STORAGE_BUCKET` is the bucket *name* — `llm-digest`, not `https://llm-digest.t3.storage.dev`.
- **Renaming a secret after wiring**. If you rename the secret in GitHub, the workflow YAML's `${{ secrets.NAME }}` reference doesn't auto-update. Update both.

## Verifying

After saving, trigger the daily-ingest workflow manually (Actions tab → daily-ingest → Run workflow). Watch the logs:

- An "ingest.start" structured event in stdout means env validation passed — the five required secrets are present.
- A `ZodError` mentioning a specific env var means that secret is missing or empty.
- A 401 / 403 on a Tigris call means the access key ID + secret pair is wrong, or the key isn't authorized for the bucket.
- A 401 from Anthropic means `ANTHROPIC_API_KEY` is wrong or the key has no budget.

## What next

- [`05-adding-feeds.md`](./05-adding-feeds.md) — the input side.
- [`06-snapshot-and-rollback.md`](./06-snapshot-and-rollback.md) — what to do when a run goes wrong despite all the secrets being right.
