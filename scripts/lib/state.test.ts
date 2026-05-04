import { describe, expect, it, vi } from "vitest";
import type { TigrisShell } from "@tigrisdata/agent-shell";
import { StorageError } from "./shell";
import {
  dedupe,
  INITIAL_STATE,
  MAX_INGESTED_URLS,
  read,
  type State,
  StateSchema,
  write,
} from "./state";

type ExecResult = { stdout: string; stderr: string; exitCode: number };

/**
 * Minimal mock that routes by command prefix. Tests that need round-trip
 * file semantics use `makeFsShell` below.
 */
function makeMockShell(
  byPrefix: Record<string, ExecResult>,
): TigrisShell {
  const exec = vi.fn(async (cmd: string) => {
    for (const [prefix, response] of Object.entries(byPrefix)) {
      if (cmd.startsWith(prefix)) return response;
    }
    return { stdout: "", stderr: `unmatched: ${cmd}`, exitCode: 1 };
  });
  return {
    exec,
    flush: vi.fn(async () => {}),
    mount: vi.fn(),
    unmount: vi.fn(),
    listMounts: vi.fn(() => []),
  } as unknown as TigrisShell;
}

/** In-memory fake of the three bash patterns state.ts emits. */
function makeFsShell(initial: Record<string, string> = {}): TigrisShell {
  const fs = new Map(Object.entries(initial));
  const unescape = (s: string) => s.replace(/'\\''/g, "'");

  const exec = vi.fn(async (cmd: string) => {
    let m = cmd.match(/^\[ -f '(.*)' \]$/);
    if (m) {
      const path = unescape(m[1]!);
      return { stdout: "", stderr: "", exitCode: fs.has(path) ? 0 : 1 };
    }
    m = cmd.match(/^cat '(.*)'$/);
    if (m) {
      const path = unescape(m[1]!);
      const content = fs.get(path);
      if (content === undefined) {
        return { stdout: "", stderr: "no such file", exitCode: 1 };
      }
      return { stdout: content, stderr: "", exitCode: 0 };
    }
    m = cmd.match(/^printf '%s' '([\s\S]*)' > '([^']*)'$/);
    if (m) {
      fs.set(unescape(m[2]!), unescape(m[1]!));
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    return { stdout: "", stderr: `unmatched: ${cmd}`, exitCode: 1 };
  });
  return {
    exec,
    flush: vi.fn(async () => {}),
    mount: vi.fn(),
    unmount: vi.fn(),
    listMounts: vi.fn(() => []),
  } as unknown as TigrisShell;
}

const FIXTURE: State = {
  ingestedUrls: ["https://a.com/1", "https://b.com/2"],
  lastRunAt: "2026-05-04T07:00:00.000Z",
  lastRunStatus: "ok",
  snapshots: [
    { name: "pre-ingest-2026-05-04", createdAt: "2026-05-04T07:00:00.000Z" },
  ],
};

describe("read", () => {
  it("returns INITIAL_STATE when state.json is absent", async () => {
    const shell = makeMockShell({
      "[ -f": { stdout: "", stderr: "", exitCode: 1 },
    });
    expect(await read(shell)).toEqual(INITIAL_STATE);
  });

  it("parses a valid state file", async () => {
    const shell = makeMockShell({
      "[ -f": { stdout: "", stderr: "", exitCode: 0 },
      cat: { stdout: JSON.stringify(FIXTURE), stderr: "", exitCode: 0 },
    });
    expect(await read(shell)).toEqual(FIXTURE);
  });

  it("throws StorageError on invalid JSON", async () => {
    const shell = makeMockShell({
      "[ -f": { stdout: "", stderr: "", exitCode: 0 },
      cat: { stdout: "not json {", stderr: "", exitCode: 0 },
    });
    await expect(read(shell)).rejects.toBeInstanceOf(StorageError);
  });

  it("throws StorageError on schema violation (silent fallback would mask corruption)", async () => {
    const shell = makeMockShell({
      "[ -f": { stdout: "", stderr: "", exitCode: 0 },
      cat: {
        stdout: JSON.stringify({ ingestedUrls: "not-an-array" }),
        stderr: "",
        exitCode: 0,
      },
    });
    await expect(read(shell)).rejects.toBeInstanceOf(StorageError);
  });

  it("throws StorageError when cat itself fails (e.g. permission denied)", async () => {
    const shell = makeMockShell({
      "[ -f": { stdout: "", stderr: "", exitCode: 0 },
      cat: { stdout: "", stderr: "permission denied", exitCode: 1 },
    });
    await expect(read(shell)).rejects.toBeInstanceOf(StorageError);
  });
});

describe("write", () => {
  it("emits printf with single-quoted JSON to the state path", async () => {
    const shell = makeMockShell({
      printf: { stdout: "", stderr: "", exitCode: 0 },
    });
    await write(shell, FIXTURE);
    const cmd = vi.mocked(shell.exec).mock.calls[0]?.[0];
    expect(cmd).toMatch(/^printf '%s' '/);
    expect(cmd).toContain("'/workspace/state.json'");
  });

  it("rejects invalid state at the schema gate (no write attempted)", async () => {
    const shell = makeMockShell({});
    await expect(
      // @ts-expect-error — deliberately invalid for the test
      write(shell, { ingestedUrls: "not-array" }),
    ).rejects.toThrow();
    expect(vi.mocked(shell.exec)).not.toHaveBeenCalled();
  });

  it("throws StorageError on non-zero printf exit", async () => {
    const shell = makeMockShell({
      printf: { stdout: "", stderr: "disk full", exitCode: 1 },
    });
    await expect(write(shell, FIXTURE)).rejects.toBeInstanceOf(StorageError);
  });

  it("respects an explicit path override", async () => {
    const shell = makeMockShell({
      printf: { stdout: "", stderr: "", exitCode: 0 },
    });
    await write(shell, FIXTURE, "/tmp/custom.json");
    const cmd = vi.mocked(shell.exec).mock.calls[0]?.[0];
    expect(cmd).toContain("'/tmp/custom.json'");
  });
});

describe("round-trip", () => {
  it("write then read returns equivalent state", async () => {
    const shell = makeFsShell();
    await write(shell, FIXTURE);
    expect(await read(shell)).toEqual(FIXTURE);
  });

  it("preserves single quotes in URL values through bash escaping", async () => {
    const shell = makeFsShell();
    const tricky: State = {
      ...FIXTURE,
      ingestedUrls: ["https://example.com/it's-here", "normal"],
    };
    await write(shell, tricky);
    expect(await read(shell)).toEqual(tricky);
  });
});

describe("dedupe", () => {
  it("filters out URLs already in state.ingestedUrls", () => {
    expect(
      dedupe(FIXTURE, ["https://a.com/1", "https://c.com/3"]),
    ).toEqual(["https://c.com/3"]);
  });

  it("preserves order of new URLs", () => {
    expect(dedupe(INITIAL_STATE, ["c", "a", "b"])).toEqual(["c", "a", "b"]);
  });

  it("dedupes within the candidates themselves", () => {
    expect(dedupe(INITIAL_STATE, ["a", "a", "b", "a"])).toEqual(["a", "b"]);
  });

  it("returns empty when every candidate is already known", () => {
    expect(dedupe(FIXTURE, FIXTURE.ingestedUrls)).toEqual([]);
  });

  it("returns empty for empty candidates", () => {
    expect(dedupe(FIXTURE, [])).toEqual([]);
  });
});

describe("INITIAL_STATE", () => {
  it("validates against StateSchema", () => {
    expect(StateSchema.safeParse(INITIAL_STATE).success).toBe(true);
  });
});

describe("MAX_INGESTED_URLS", () => {
  it("matches the cap PLAN.md Step 7 will truncate to", () => {
    expect(MAX_INGESTED_URLS).toBe(10_000);
  });
});
