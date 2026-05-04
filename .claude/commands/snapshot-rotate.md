# /snapshot-rotate

Housekeeping. Prune old snapshots in the bucket per a retention policy.

## Default policy

- Keep all snapshots from the last 30 days.
- Keep one snapshot per week (Sunday) for the prior 90 days.
- Keep one snapshot per month forever.
- Delete everything else.

## Behavior

1. List all snapshots on the bucket.
2. Apply the policy above to determine which to keep.
3. Delete the rest.
4. Update `state.json` snapshots index.
5. Return JSON: `{ kept: [...], deleted: [...] }`.

## Note

Snapshots are cheap on Tigris but not free. Run weekly or monthly. The default `daily-ingest.yml` does NOT run this automatically; add a separate `monthly-rotate.yml` workflow if you want it scheduled.

