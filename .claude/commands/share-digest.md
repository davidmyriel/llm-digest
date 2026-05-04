# /share-digest

Generate a presigned URL for a digest and (optionally) post to notification channels.

## Inputs

- `date`: YYYY-MM-DD. Defaults to today.
- `notify`: boolean. If true, POST the URL to channels in `config/notify.yml`. Default false.

## Behavior

1. Resolve the digest file path: `wiki/digest/<date>.md`. Error if not found.
2. Run `presign <path> --expires <config.presign_expiry_seconds>` to get a URL.
3. If `notify`, POST the URL plus a one-line summary to each enabled channel.
4. Return the URL on stdout.

## Note

This command is exposed for interactive use ("send me yesterday's digest again"). The cron in `daily-ingest.yml` calls `presign` and the notification logic directly via `scripts/share.ts`, not through this slash command.

