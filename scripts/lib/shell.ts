import { TigrisShell } from "@tigrisdata/agent-shell";
import { z } from "zod";

/**
 * Failures from the wiki agent's reasoning or output — slash command
 * non-zero exits, missing required output, etc. Thrown by Step 6's
 * agent.ts; exported here so callers can `instanceof` against one
 * import surface.
 */
export class AgentError extends Error {
  override name = "AgentError" as const;
}

/**
 * Failures from agent-shell or Tigris — `snapshot` exit non-zero,
 * `presign` not found, `fork` rejected, etc. Usually not retryable
 * within the same run.
 */
export class StorageError extends Error {
  override name = "StorageError" as const;
}

const TigrisEnv = z.object({
  TIGRIS_STORAGE_ACCESS_KEY_ID: z.string().min(1),
  TIGRIS_STORAGE_SECRET_ACCESS_KEY: z.string().min(1),
  TIGRIS_STORAGE_BUCKET: z.string().min(1),
  TIGRIS_STORAGE_ENDPOINT: z.string().url().optional(),
});

export type ShellFactory = () => TigrisShell;

function defaultShellFactory(): TigrisShell {
  const env = TigrisEnv.parse(process.env);
  return new TigrisShell({
    accessKeyId: env.TIGRIS_STORAGE_ACCESS_KEY_ID,
    secretAccessKey: env.TIGRIS_STORAGE_SECRET_ACCESS_KEY,
    bucket: env.TIGRIS_STORAGE_BUCKET,
    endpoint: env.TIGRIS_STORAGE_ENDPOINT,
  });
}

/**
 * Open a TigrisShell, run `fn(shell)`, and `flush()` on success. If `fn`
 * throws, flush is skipped — the in-memory cache is discarded and the
 * bucket stays in its prior state. This is the same-run rollback
 * mechanism (see AGENT_SHELL_FEATURES.md Feature 1).
 *
 * The `factory` option exists for tests; production callers omit it.
 */
export async function withShell<T>(
  fn: (shell: TigrisShell) => Promise<T>,
  opts?: { factory?: ShellFactory },
): Promise<T> {
  const factory = opts?.factory ?? defaultShellFactory;
  const shell = factory();
  const result = await fn(shell);
  await shell.flush();
  return result;
}

function bashEscape(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Take a named snapshot of `bucket`. Returns the `snapshotVersion`
 * that `fork --snapshot <version>` consumes for manual recovery.
 * Note: there is no in-place restore — see PLAN.md Step 3 and
 * AGENT_SHELL_FEATURES.md Feature 3.
 */
export async function snapshot(
  shell: TigrisShell,
  bucket: string,
  name: string,
): Promise<string> {
  const result = await shell.exec(
    `snapshot ${bashEscape(bucket)} --name ${bashEscape(name)}`,
  );
  if (result.exitCode !== 0) {
    throw new StorageError(
      `snapshot ${bucket} (--name ${name}) failed: ${result.stderr.trim()}`,
    );
  }
  return result.stdout.trim();
}

/** Generate a time-limited GET URL for `path`. */
export async function presign(
  shell: TigrisShell,
  path: string,
  expiresSec: number,
): Promise<string> {
  const result = await shell.exec(
    `presign ${bashEscape(path)} --expires ${expiresSec}`,
  );
  if (result.exitCode !== 0) {
    throw new StorageError(
      `presign ${path} failed: ${result.stderr.trim()}`,
    );
  }
  return result.stdout.trim();
}

/**
 * Fork `srcBucket` into `dstBucket`. With `opts.snapshotVersion` set,
 * fork from a specific historical snapshot — the manual recovery path
 * documented in `docs/06-snapshot-and-rollback.md`.
 */
export async function fork(
  shell: TigrisShell,
  srcBucket: string,
  dstBucket: string,
  opts?: { snapshotVersion?: string },
): Promise<void> {
  const snapArg = opts?.snapshotVersion
    ? ` --snapshot ${bashEscape(opts.snapshotVersion)}`
    : "";
  const result = await shell.exec(
    `fork ${bashEscape(srcBucket)} ${bashEscape(dstBucket)}${snapArg}`,
  );
  if (result.exitCode !== 0) {
    throw new StorageError(
      `fork ${srcBucket} -> ${dstBucket} failed: ${result.stderr.trim()}`,
    );
  }
}
