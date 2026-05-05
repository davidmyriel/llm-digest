/**
 * Step 6 verification: prove that a throw inside `withMountedBucket` does
 * NOT promote the in-memory writes to the Tigris bucket.
 *
 * This is the load-bearing claim of the redesign (TIGRIS_FEATURES.md
 * Shell-1). If this script fails, surface it as a blocker per
 * PLAN.md Step 6.
 *
 * Usage (requires a writable test bucket and matching env):
 *
 *   TIGRIS_STORAGE_ACCESS_KEY_ID=...   \
 *   TIGRIS_STORAGE_SECRET_ACCESS_KEY=... \
 *   TIGRIS_STORAGE_BUCKET=...            \
 *     npx tsx scripts/experiments/shell-flush.ts
 *
 * Exit codes:
 *   0 — PASS: sentinel absent in bucket after the throw, as expected.
 *   1 — FAIL: sentinel present in bucket, OR an unexpected error.
 *   2 — SKIP: env not set; experiment cannot run.
 */
import { list, remove } from "@tigrisdata/storage";
import { withMountedBucket } from "../lib/shell.js";

const SENTINEL_PATH = `experiments/shell-flush-sentinel-${Date.now()}.txt`;
const SENTINEL_BODY =
  "if you see this in the bucket, atomic-flush rollback failed";

const SKIP_REASON =
  "TIGRIS_STORAGE_ACCESS_KEY_ID / SECRET_ACCESS_KEY / BUCKET must be set";

async function main() {
  if (
    !process.env["TIGRIS_STORAGE_ACCESS_KEY_ID"] ||
    !process.env["TIGRIS_STORAGE_SECRET_ACCESS_KEY"] ||
    !process.env["TIGRIS_STORAGE_BUCKET"]
  ) {
    console.log(`SKIP: ${SKIP_REASON}`);
    process.exit(2);
  }

  // Steps 1-3: mount, write sentinel, throw.
  let threwAsExpected = false;
  try {
    await withMountedBucket(async (shell) => {
      await shell.writeFile(SENTINEL_PATH, SENTINEL_BODY);
      throw new Error("intentional throw to verify discard semantics");
    });
  } catch (e) {
    if (
      e instanceof Error &&
      e.message.includes("intentional throw to verify discard semantics")
    ) {
      threwAsExpected = true;
    } else {
      console.error("FAIL: unexpected error from withMountedBucket:", e);
      process.exit(1);
    }
  }

  if (!threwAsExpected) {
    console.error("FAIL: withMountedBucket did not throw as expected");
    process.exit(1);
  }

  // Step 4: list the bucket via the SDK directly (bypassing agent-shell)
  // and assert the sentinel is NOT present.
  const result = await list({ prefix: "experiments/" });
  if (result.error) {
    console.error("FAIL: list() failed:", result.error.message);
    process.exit(1);
  }

  const sentinelInBucket = result.data.items.some(
    (item) => item.name === SENTINEL_PATH,
  );

  if (sentinelInBucket) {
    console.error(
      "FAIL: sentinel IS in the bucket — withMountedBucket flushed on throw.",
    );
    console.error(`  path: ${SENTINEL_PATH}`);
    console.error(
      "  Atomic-flush rollback is NOT a structural property of agent-shell as wired.",
    );
    console.error("  Surface this as a blocker per PLAN.md Step 6.");
    // Best-effort cleanup so a botched run doesn't leave litter.
    await remove(SENTINEL_PATH).catch(() => {});
    process.exit(1);
  }

  console.log(
    "PASS: sentinel absent after throw — atomic-flush rollback verified.",
  );
  process.exit(0);
}

main().catch((e) => {
  console.error("ERROR:", e);
  process.exit(1);
});
