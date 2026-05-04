import { TigrisShell } from "@tigrisdata/agent-shell";
import { z } from "zod";
import { StorageError } from "./shell";

/**
 * `state.json` lives at the bucket root. With agent-shell's auto-mount,
 * that surfaces as `/workspace/state.json` inside the shell.
 */
export const STATE_PATH = "/workspace/state.json";

/** Hard cap on `ingestedUrls` to keep state.json size bounded. */
export const MAX_INGESTED_URLS = 10_000;

export const StateSchema = z.object({
  ingestedUrls: z.array(z.string()),
  /** ISO 8601 timestamp. Format is our responsibility (we write ISO). */
  lastRunAt: z.string(),
  /**
   * Per the skip-flush rollback model (commit 779bb0d), aborted/failed
   * runs never reach `flush()`, so the persisted value will only ever
   * be "ok". The other variants are kept on the schema for future use
   * (e.g., if Step 11 verification surfaces a use case for them).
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

function bashEscape(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Read state.json from the bucket. Returns `INITIAL_STATE` if the file
 * doesn't exist (first run); throws `StorageError` if it exists but is
 * unreadable, malformed JSON, or fails schema validation — silently
 * falling back to `INITIAL_STATE` would mask bucket corruption.
 */
export async function read(
  shell: TigrisShell,
  path: string = STATE_PATH,
): Promise<State> {
  const exists = await shell.exec(`[ -f ${bashEscape(path)} ]`);
  if (exists.exitCode !== 0) return INITIAL_STATE;

  const result = await shell.exec(`cat ${bashEscape(path)}`);
  if (result.exitCode !== 0) {
    throw new StorageError(
      `reading ${path} failed: ${result.stderr.trim()}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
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
 * Write state to state.json. Validates against the schema before issuing
 * the write so caller bugs surface immediately rather than corrupting
 * the bucket.
 */
export async function write(
  shell: TigrisShell,
  state: State,
  path: string = STATE_PATH,
): Promise<void> {
  StateSchema.parse(state);
  const json = JSON.stringify(state, null, 2);
  const result = await shell.exec(
    `printf '%s' ${bashEscape(json)} > ${bashEscape(path)}`,
  );
  if (result.exitCode !== 0) {
    throw new StorageError(
      `writing ${path} failed: ${result.stderr.trim()}`,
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
