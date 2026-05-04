import { describe, expect, it, vi } from "vitest";
import type { TigrisShell } from "@tigrisdata/agent-shell";
import { fork, presign, snapshot, StorageError, withShell } from "./shell";

type ExecResult = { stdout: string; stderr: string; exitCode: number };
type ExecImpl = (cmd: string) => Promise<ExecResult>;

function makeMockShell(execImpl?: ExecImpl): TigrisShell {
  const exec = vi.fn<ExecImpl>(
    execImpl ?? (async () => ({ stdout: "", stderr: "", exitCode: 0 })),
  );
  const flush = vi.fn(async () => {});
  return {
    exec,
    flush,
    mount: vi.fn(),
    unmount: vi.fn(),
    listMounts: vi.fn(() => []),
  } as unknown as TigrisShell;
}

describe("withShell", () => {
  it("calls flush() on success", async () => {
    const shell = makeMockShell();
    await withShell(async () => undefined, { factory: () => shell });
    expect(shell.flush).toHaveBeenCalledOnce();
  });

  it("returns the inner function's value", async () => {
    const shell = makeMockShell();
    const out = await withShell(async () => 42, { factory: () => shell });
    expect(out).toBe(42);
  });

  it("never calls flush() if fn throws — same-run rollback", async () => {
    const shell = makeMockShell();
    await expect(
      withShell(
        async () => {
          throw new Error("boom");
        },
        { factory: () => shell },
      ),
    ).rejects.toThrow("boom");
    expect(shell.flush).not.toHaveBeenCalled();
  });
});

describe("snapshot", () => {
  it("returns the trimmed snapshotVersion from stdout", async () => {
    const shell = makeMockShell(async () => ({
      stdout: "1730937600\n",
      stderr: "",
      exitCode: 0,
    }));
    const ver = await snapshot(shell, "llm-digest", "pre-ingest-2026-05-04");
    expect(ver).toBe("1730937600");
  });

  it("throws StorageError on non-zero exit", async () => {
    const shell = makeMockShell(async () => ({
      stdout: "",
      stderr: "snapshot: bucket not found\n",
      exitCode: 1,
    }));
    await expect(snapshot(shell, "missing", "x")).rejects.toBeInstanceOf(
      StorageError,
    );
  });

  it("escapes single quotes in bucket and name", async () => {
    const shell = makeMockShell();
    await snapshot(shell, "buc'ket", "na'me");
    const cmd = vi.mocked(shell.exec).mock.calls[0]?.[0];
    expect(cmd).toBe("snapshot 'buc'\\''ket' --name 'na'\\''me'");
  });
});

describe("presign", () => {
  it("returns the URL from stdout", async () => {
    const shell = makeMockShell(async () => ({
      stdout: "https://t3.storage.dev/llm-digest/wiki/digest.md?X-Amz-...\n",
      stderr: "",
      exitCode: 0,
    }));
    const url = await presign(shell, "/wiki/digest.md", 86400);
    expect(url).toBe(
      "https://t3.storage.dev/llm-digest/wiki/digest.md?X-Amz-...",
    );
  });

  it("passes --expires as the literal integer", async () => {
    const shell = makeMockShell();
    await presign(shell, "/p", 2592000);
    const cmd = vi.mocked(shell.exec).mock.calls[0]?.[0];
    expect(cmd).toBe("presign '/p' --expires 2592000");
  });

  it("throws StorageError on non-zero exit", async () => {
    const shell = makeMockShell(async () => ({
      stdout: "",
      stderr: "presign: not found\n",
      exitCode: 1,
    }));
    await expect(presign(shell, "/missing", 60)).rejects.toBeInstanceOf(
      StorageError,
    );
  });
});

describe("fork", () => {
  it("calls fork without --snapshot when no opts", async () => {
    const shell = makeMockShell();
    await fork(shell, "llm-digest", "llm-digest-recovered");
    const cmd = vi.mocked(shell.exec).mock.calls[0]?.[0];
    expect(cmd).toBe("fork 'llm-digest' 'llm-digest-recovered'");
  });

  it("includes --snapshot <version> when provided", async () => {
    const shell = makeMockShell();
    await fork(shell, "llm-digest", "llm-digest-recovered", {
      snapshotVersion: "1730937600",
    });
    const cmd = vi.mocked(shell.exec).mock.calls[0]?.[0];
    expect(cmd).toBe(
      "fork 'llm-digest' 'llm-digest-recovered' --snapshot '1730937600'",
    );
  });

  it("throws StorageError on non-zero exit", async () => {
    const shell = makeMockShell(async () => ({
      stdout: "",
      stderr: "fork: invalid name\n",
      exitCode: 1,
    }));
    await expect(fork(shell, "s", "d")).rejects.toBeInstanceOf(StorageError);
  });
});
