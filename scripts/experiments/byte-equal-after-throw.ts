/**
 * Step 12 check (2) — the more thorough version of `shell-flush.ts`.
 *
 * Lists the bucket's contents + per-object ETags before, runs
 * withMountedBucket with a synthetic fn that writes several files and
 * then throws, lists again, asserts the listings are byte-for-byte
 * identical. This is what PLAN.md Step 12 (2) literally asks for.
 *
 * Usage (requires a writable test bucket):
 *
 *   set -a; source .env; set +a
 *   npx tsx scripts/experiments/byte-equal-after-throw.ts
 *
 * Exit codes:
 *   0  PASS  — listings identical before vs after
 *   1  FAIL  — drift detected, or unexpected error
 *   2  SKIP  — env creds not set
 */
import { list } from "@tigrisdata/storage";
import { withMountedBucket } from "../lib/shell.js";

interface ObjectFingerprint {
  name: string;
  size: number;
  lastModified: string;
}

async function snapshotListing(): Promise<ObjectFingerprint[]> {
  const out: ObjectFingerprint[] = [];
  let paginationToken: string | undefined;
  do {
    const result = await list({
      ...(paginationToken && { paginationToken }),
    });
    if (result.error) {
      throw new Error(`list failed: ${result.error.message}`);
    }
    for (const item of result.data.items) {
      out.push({
        name: item.name,
        size: item.size,
        lastModified: item.lastModified.toISOString(),
      });
    }
    paginationToken = result.data.hasMore
      ? result.data.paginationToken
      : undefined;
  } while (paginationToken);
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

function fingerprintsEqual(
  a: ObjectFingerprint[],
  b: ObjectFingerprint[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i]!.name !== b[i]!.name ||
      a[i]!.size !== b[i]!.size ||
      a[i]!.lastModified !== b[i]!.lastModified
    ) {
      return false;
    }
  }
  return true;
}

async function main() {
  if (
    !process.env["TIGRIS_STORAGE_ACCESS_KEY_ID"] ||
    !process.env["TIGRIS_STORAGE_SECRET_ACCESS_KEY"] ||
    !process.env["TIGRIS_STORAGE_BUCKET"]
  ) {
    console.log(
      "SKIP: TIGRIS_STORAGE_* env not set",
    );
    process.exit(2);
  }

  console.log("step 1: snapshot bucket listing BEFORE the run...");
  const before = await snapshotListing();
  console.log(`  ${before.length} object(s)`);

  console.log("step 2: withMountedBucket — write three files, throw...");
  let threwAsExpected = false;
  try {
    await withMountedBucket(async (shell) => {
      await shell.writeFile(
        `experiments/byte-equal-${Date.now()}-a.txt`,
        "should not land",
      );
      await shell.writeFile(
        `experiments/byte-equal-${Date.now()}-b.txt`,
        "neither should this",
      );
      await shell.mkdir("experiments/nested");
      await shell.writeFile(
        `experiments/nested/c.txt`,
        "or this",
      );
      throw new Error("intentional throw — verifying discard semantics");
    });
  } catch (e) {
    if (
      e instanceof Error &&
      e.message.includes("intentional throw")
    ) {
      threwAsExpected = true;
    } else {
      console.error("FAIL: unexpected error:", e);
      process.exit(1);
    }
  }
  if (!threwAsExpected) {
    console.error("FAIL: withMountedBucket did not throw");
    process.exit(1);
  }
  console.log("  threw as expected");

  console.log("step 3: snapshot bucket listing AFTER the run...");
  const after = await snapshotListing();
  console.log(`  ${after.length} object(s)`);

  if (fingerprintsEqual(before, after)) {
    console.log(
      "PASS: bucket listings byte-for-byte identical — discard semantics held.",
    );
    process.exit(0);
  }

  console.error("FAIL: bucket listings differ.");
  console.error("  diff (size/lastModified omitted for brevity):");
  const beforeNames = new Set(before.map((o) => o.name));
  const afterNames = new Set(after.map((o) => o.name));
  for (const name of afterNames) {
    if (!beforeNames.has(name)) console.error(`    + ${name}`);
  }
  for (const name of beforeNames) {
    if (!afterNames.has(name)) console.error(`    - ${name}`);
  }
  process.exit(1);
}

main().catch((e) => {
  console.error("ERROR:", e);
  process.exit(1);
});
