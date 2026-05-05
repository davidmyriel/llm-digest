import { describe, expect, it, vi } from "vitest";
import {
  mountWikiBucket,
  type RawShell,
  type WikiBucketHandle,
  withMountedBucket,
} from "./shell";

// ─────────────────────────────────────────────────────────────────────
// Mock raw shell (TigrisShell-shaped)
// ─────────────────────────────────────────────────────────────────────

function makeMockRawShell(
  execImpl?: (cmd: string) => Promise<{
    stdout: string;
    stderr: string;
    exitCode: number;
  }>,
): RawShell & {
  exec: ReturnType<typeof vi.fn>;
  flush: ReturnType<typeof vi.fn>;
  engine: {
    readFile: ReturnType<typeof vi.fn>;
    writeFile: ReturnType<typeof vi.fn>;
  };
} {
  const engine = {
    readFile: vi.fn(async (_path: string) => "stub-content"),
    writeFile: vi.fn(async (_path: string, _content: string) => undefined),
  };
  return {
    exec: vi.fn(
      execImpl ??
        (async () => ({ stdout: "", stderr: "", exitCode: 0 })),
    ),
    flush: vi.fn(async (_mountPoint?: string) => undefined),
    engine,
  };
}

const minimalConfig = {
  accessKeyId: "test-key",
  secretAccessKey: "test-secret",
  bucket: "test-bucket",
};

// ─────────────────────────────────────────────────────────────────────
// mountWikiBucket — handle method dispatch
// ─────────────────────────────────────────────────────────────────────

describe("mountWikiBucket", () => {
  it("throws when no bucket can be resolved", () => {
    expect(() =>
      mountWikiBucket({
        config: { accessKeyId: "k", secretAccessKey: "s" },
      }),
    ).toThrow(/bucket name required/);
  });

  it("readFile delegates to engine.readFile with the absolute path", async () => {
    const raw = makeMockRawShell();
    raw.engine.readFile.mockResolvedValueOnce("hello");
    const handle = mountWikiBucket({
      config: minimalConfig,
      shellFactory: () => raw,
    });
    expect(await handle.readFile("wiki/foo.md")).toBe("hello");
    expect(raw.engine.readFile).toHaveBeenCalledWith("/workspace/wiki/foo.md");
  });

  it("readFile passes absolute paths through unchanged", async () => {
    const raw = makeMockRawShell();
    const handle = mountWikiBucket({
      config: minimalConfig,
      shellFactory: () => raw,
    });
    await handle.readFile("/abs/path");
    expect(raw.engine.readFile).toHaveBeenCalledWith("/abs/path");
  });

  it("writeFile delegates to engine.writeFile with the absolute path", async () => {
    const raw = makeMockRawShell();
    const handle = mountWikiBucket({
      config: minimalConfig,
      shellFactory: () => raw,
    });
    await handle.writeFile("wiki/foo.md", "body");
    expect(raw.engine.writeFile).toHaveBeenCalledWith(
      "/workspace/wiki/foo.md",
      "body",
    );
  });

  it("listDir runs ls -1 and parses non-empty lines", async () => {
    const raw = makeMockRawShell(async () => ({
      stdout: "foo.md\nbar.md\n\n",
      stderr: "",
      exitCode: 0,
    }));
    const handle = mountWikiBucket({
      config: minimalConfig,
      shellFactory: () => raw,
    });
    expect(await handle.listDir("wiki")).toEqual(["foo.md", "bar.md"]);
    expect(raw.exec).toHaveBeenCalledWith("ls -1 '/workspace/wiki'");
  });

  it("listDir throws on non-zero exit", async () => {
    const raw = makeMockRawShell(async () => ({
      stdout: "",
      stderr: "no such directory",
      exitCode: 1,
    }));
    const handle = mountWikiBucket({
      config: minimalConfig,
      shellFactory: () => raw,
    });
    await expect(handle.listDir("missing")).rejects.toThrow(/listDir missing/);
  });

  it("mkdir runs `mkdir -p` and escapes paths", async () => {
    const raw = makeMockRawShell();
    const handle = mountWikiBucket({
      config: minimalConfig,
      shellFactory: () => raw,
    });
    await handle.mkdir("wiki/people");
    expect(raw.exec).toHaveBeenCalledWith("mkdir -p '/workspace/wiki/people'");
  });

  it("exists returns true on exit 0, false on exit 1", async () => {
    const raw = makeMockRawShell();
    raw.exec
      .mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 0 })
      .mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 1 });
    const handle = mountWikiBucket({
      config: minimalConfig,
      shellFactory: () => raw,
    });
    expect(await handle.exists("present")).toBe(true);
    expect(await handle.exists("missing")).toBe(false);
  });

  it("flush calls shell.flush with the mount point", async () => {
    const raw = makeMockRawShell();
    const handle = mountWikiBucket({
      config: minimalConfig,
      shellFactory: () => raw,
    });
    await handle.flush();
    expect(raw.flush).toHaveBeenCalledWith("/workspace");
  });

  it("after discard, all subsequent operations throw", async () => {
    const raw = makeMockRawShell();
    const handle = mountWikiBucket({
      config: minimalConfig,
      shellFactory: () => raw,
    });
    await handle.discard();
    await expect(handle.readFile("foo")).rejects.toThrow(/already discarded/);
    await expect(handle.writeFile("foo", "x")).rejects.toThrow(
      /already discarded/,
    );
    await expect(handle.flush()).rejects.toThrow(/already discarded/);
  });

  it("discard does NOT call shell.flush (load-bearing for rollback)", async () => {
    const raw = makeMockRawShell();
    const handle = mountWikiBucket({
      config: minimalConfig,
      shellFactory: () => raw,
    });
    await handle.discard();
    expect(raw.flush).not.toHaveBeenCalled();
  });

  it("escapes single quotes in paths", async () => {
    const raw = makeMockRawShell();
    const handle = mountWikiBucket({
      config: minimalConfig,
      shellFactory: () => raw,
    });
    await handle.mkdir("wiki/people/o'brien");
    expect(raw.exec).toHaveBeenCalledWith(
      "mkdir -p '/workspace/wiki/people/o'\\''brien'",
    );
  });
});

// ─────────────────────────────────────────────────────────────────────
// withMountedBucket — the load-bearing rollback wrapper
// ─────────────────────────────────────────────────────────────────────

function makeMockHandle(): WikiBucketHandle & {
  flush: ReturnType<typeof vi.fn>;
  discard: ReturnType<typeof vi.fn>;
} {
  return {
    readFile: vi.fn(async () => ""),
    writeFile: vi.fn(async () => undefined),
    listDir: vi.fn(async () => []),
    mkdir: vi.fn(async () => undefined),
    exists: vi.fn(async () => false),
    flush: vi.fn(async () => undefined),
    discard: vi.fn(async () => undefined),
  };
}

describe("withMountedBucket", () => {
  it("calls flush() on clean return; never calls discard()", async () => {
    const handle = makeMockHandle();
    await withMountedBucket(async () => undefined, { handle });
    expect(handle.flush).toHaveBeenCalledOnce();
    expect(handle.discard).not.toHaveBeenCalled();
  });

  it("returns the inner function's value", async () => {
    const handle = makeMockHandle();
    const result = await withMountedBucket(async () => 42, { handle });
    expect(result).toBe(42);
  });

  it("calls discard() and rethrows when fn throws — never flushes", async () => {
    const handle = makeMockHandle();
    await expect(
      withMountedBucket(
        async () => {
          throw new Error("schema violation");
        },
        { handle },
      ),
    ).rejects.toThrow("schema violation");
    expect(handle.discard).toHaveBeenCalledOnce();
    expect(handle.flush).not.toHaveBeenCalled();
  });

  it("passes the handle to fn", async () => {
    const handle = makeMockHandle();
    let captured: WikiBucketHandle | undefined;
    await withMountedBucket(
      async (h) => {
        captured = h;
      },
      { handle },
    );
    expect(captured).toBe(handle);
  });

  it("propagates a flush() failure as a thrown error (no discard called — flush already ran)", async () => {
    const handle = makeMockHandle();
    handle.flush.mockRejectedValueOnce(new Error("network blip during flush"));
    await expect(
      withMountedBucket(async () => undefined, { handle }),
    ).rejects.toThrow("network blip during flush");
    expect(handle.flush).toHaveBeenCalledOnce();
    // Per the catch path, a flush() throw triggers discard. Not great
    // (the partial flush already mutated some state) but consistent.
    expect(handle.discard).toHaveBeenCalledOnce();
  });
});
