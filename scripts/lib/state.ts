import * as sdk from "@tigrisdata/storage";
import type { TigrisConfig } from "@tigrisdata/storage";
import { z } from "zod";
import { StorageError } from "./storage";

/**
 * `state.json` lives at the bucket root. State is metadata about the
 * runner — not user-facing wiki content — so it bypasses agent-shell
 * and is written directly through the SDK after `flush()` succeeds.
 */
export const STATE_PATH = "state.json";

/** Hard cap on `ingestedUrls` to keep state.json size bounded. */
export const MAX_INGESTED_URLS = 10_000;

export const StateSchema = z.object({
  ingestedUrls: z.array(z.string()),
  /** ISO 8601 timestamp. Format is our responsibility (we always write ISO). */
  lastRunAt: z.string(),
  /**
   * In the redesigned (agent-shell) flow, aborted runs throw out of
   * `withMountedBucket`, agent-shell discards the buffer, and the
   * runner never reaches `state.write()` — so the persisted value will
   * usually be "ok". The other variants exist for the cases where the
   * runner itself decides to record a failure (e.g. retryable
   * post-flush failure during state.write).
   */
  lastRunStatus: z.enum(["ok", "rolled_back", "failed"]),
  snapshots: z.array(
    z.object({
      name: z.string(),
      createdAt: z.string(),
    }),
  ),
});

export type State = z.infer<typeof StateSchema>;

export const INITIAL_STATE: State = {
  ingestedUrls: [],
  lastRunAt: new Date(0).toISOString(),
  lastRunStatus: "ok",
  snapshots: [],
};

/** SDK subset this module uses. Tests inject a mock via `opts.sdk`. */
export type StateSdk = Pick<typeof sdk, "head" | "get" | "put">;

const realSdk: StateSdk = sdk;

export interface StateOpts {
  config?: TigrisConfig;
  path?: string;
  sdk?: StateSdk;
}

/**
 * Read state.json. Returns `INITIAL_STATE` when the object is absent
 * (first run). Throws `StorageError` on unreadable / malformed-JSON /
 * schema-violation rather than silently falling back, since silent
 * fallback would mask bucket corruption.
 *
 * Uses `head()` to distinguish "absent" from real errors cleanly —
 * `get()`'s error type is generic `Error` with no 404 discriminator.
 */
export async function read(opts: StateOpts = {}): Promise<State> {
  const s = opts.sdk ?? realSdk;
  const path = opts.path ?? STATE_PATH;

  const headResult = await s.head(path, {
    ...(opts.config && { config: opts.config }),
  });
  if (headResult.error) {
    throw new StorageError(
      `read ${path} (head) failed: ${headResult.error.message}`,
    );
  }
  if (headResult.data === undefined) return INITIAL_STATE;

  const getResult = await s.get(path, "string", {
    ...(opts.config && { config: opts.config }),
  });
  if (getResult.error) {
    throw new StorageError(
      `read ${path} failed: ${getResult.error.message}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(getResult.data);
  } catch (e) {
    throw new StorageError(
      `${path} is not valid JSON: ${(e as Error).message}`,
    );
  }

  const validated = StateSchema.safeParse(parsed);
  if (!validated.success) {
    throw new StorageError(
      `${path} fails schema validation: ${validated.error.message}`,
    );
  }
  return validated.data;
}

/**
 * Write state. Schema-validates first so caller bugs surface as
 * `ZodError` immediately rather than corrupting state.json.
 */
export async function write(
  state: State,
  opts: StateOpts = {},
): Promise<void> {
  StateSchema.parse(state);
  const s = opts.sdk ?? realSdk;
  const path = opts.path ?? STATE_PATH;
  const body = JSON.stringify(state, null, 2);
  const result = await s.put(path, body, {
    contentType: "application/json",
    allowOverwrite: true,
    ...(opts.config && { config: opts.config }),
  });
  if (result.error) {
    throw new StorageError(
      `write ${path} failed: ${result.error.message}`,
    );
  }
}

/**
 * Return URLs in `candidateUrls` that aren't already in
 * `state.ingestedUrls`. Preserves first-seen order and de-duplicates
 * within `candidateUrls` itself.
 */
export function dedupe(
  state: State,
  candidateUrls: readonly string[],
): string[] {
  const seen = new Set(state.ingestedUrls);
  const out: string[] = [];
  for (const url of candidateUrls) {
    if (!seen.has(url)) {
      out.push(url);
      seen.add(url);
    }
  }
  return out;
}
