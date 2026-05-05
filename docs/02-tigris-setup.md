# Tigris setup

What you need from [Tigris](https://www.tigrisdata.com): one bucket and one access key. Both are free-tier-compatible at this volume.

## 1. Sign up

[console.tigrisdata.com](https://console.tigrisdata.com). Free tier covers personal use comfortably — `llm-digest` writes maybe a few MB per day.

## 2. Create a bucket

Console → **Buckets** → **Create bucket**.

- **Name**: anything you want. `llm-digest` is fine; pick something descriptive if you're running multiple instances. The name is what you'll set as `TIGRIS_STORAGE_BUCKET` in step 3.
- **Visibility**: **Private**. Digests get shared via presigned URLs; the bucket itself should never be world-readable.
- **Region**: pick one geographically near where your GitHub Actions runners run (US East / `iad` is a good default — GitHub's default runners are US-based).
- **Snapshots**: **enable**. The daily ingest takes a `pre-ingest-<runId>` snapshot before each run (Tigris-2 in [`../TIGRIS_FEATURES.md`](../TIGRIS_FEATURES.md)). Without snapshots enabled, the first run will fail at `createBucketSnapshot` with "Unable to create bucket snapshot". If you forget and only realize after creation, the SDK's `updateBucket` does NOT expose a snapshot toggle — you'll need to delete the bucket and recreate (note Tigris has a name-recycling delay; pick a different name on retry).

You don't need to enable any of the other optional features (CORS, lifecycle rules, notifications) for v1.

## 3. Generate an access key

Console → **Access keys** → **Create**.

- Scope it to **only this bucket** if your console offers a scoping option (some Tigris accounts have account-wide keys; in that case, scope at the IAM level).
- Permissions: read + write. The agent reads existing wiki pages, writes new ones, and does `head`/`list`/`put` for state and queue.
- Copy the access key ID and the secret access key **immediately** — Tigris won't show the secret again. Store them somewhere safe; you'll add them as GitHub secrets in [`03-github-secrets.md`](./03-github-secrets.md).

## 4. (Optional) Verify with `aws` or `rclone`

Tigris is S3-compatible, so the standard tools work. A quick smoke-test:

```bash
aws s3 ls s3://your-bucket-name/ \
  --endpoint-url https://t3.storage.dev \
  --region auto

# Or with rclone (which is what you'll use to mirror the wiki to your laptop later):
rclone config        # add a "tigris" remote, type s3, endpoint https://t3.storage.dev
rclone ls tigris:your-bucket-name
```

The bucket will be empty on first inspection. The first daily-ingest run populates `wiki/`, `sources/`, and `state.json`.

## 5. (Optional) Different endpoint

The default endpoint is `https://t3.storage.dev`. If you're on a self-hosted Tigris or a non-default region, set `TIGRIS_STORAGE_ENDPOINT` as an extra GitHub secret. The SDK and `@tigrisdata/agent-shell` both read it from env automatically.

## What next

- [`03-github-secrets.md`](./03-github-secrets.md) — wire the credentials into your repo.
- [`06-snapshot-and-rollback.md`](./06-snapshot-and-rollback.md) — how snapshots accrue and how recovery works.
