# /ingest-url

Single-URL convenience wrapper around `/ingest-batch`.

## Inputs

- `url`: one URL to ingest.

## Behavior

Identical to `/ingest-batch` with `urls: [url]`. Used interactively when the user wants to ingest one article without waiting for the cron.

