import { TigrisShell } from "@tigrisdata/agent-shell";
import type { TigrisConfig } from "@tigrisdata/agent-shell";
import { z } from "zod";

/**
 * agent-shell auto-mounts the configured bucket at `/workspace`.
 * Tool implementations write paths like `wiki/foo.md` which we resolve
 * to absolute `/workspace/wiki/foo.md`.
 */
export const MOUNT_POINT = "/workspace";

/**
 * The handle tool implementations write through. Errors from any method
 * bubble out of the agent loop and trigger `discard()` in `withMountedBucket`.
 *
 * The lifecycle methods (`flush`, `discard`) are owned by `withMountedBucket`;
 * tool implementations should not call them directly.
 */
export interface WikiBucketHandle {
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  listDir(path: string): Promise<string[]>;
  mkdir(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  /** Promote the in-memory buffer to Tigris atomically. Owned by the wrapper. */
  flush(): Promise<void>;
  /** Abandon the buffer; subsequent operations throw. Owned by the wrapper. */
  discard(): Promise<void>;
}

/**
 * Subset of TigrisShell + its underlying just-bash engine that the wrapper
 * uses. Tests inject a structurally-compatible mock via `opts.shellFactory`.
 */
export interface RawShell {
  exec(command: string): Promise<{
    stdout: string;
    stderr: string;
    exitCode: number;
  }>;
  flush(mountPoint?: string): Promise<void>;
  unmount?(mountPoint: string): void;
  readonly engine: {
    readFile(path: string): Promise<string>;
    writeFile(path: string, content: string): Promise<void>;
  };
}

export interface MountWikiBucketOpts {
  config?: TigrisConfig;
  /** Bucket name override. Defaults to TIGRIS_STORAGE_BUCKET env. */
  bucket?: string;
  /** Mount point override. Defaults to /workspace. */
  mountPoint?: string;
  /** Constructor injection for tests. */
  shellFactory?: (cfg: TigrisConfig) => RawShell;
}

const TigrisEnv = z.object({
  TIGRIS_STORAGE_ACCESS_KEY_ID: z.string().min(1),
  TIGRIS_STORAGE_SECRET_ACCESS_KEY: z.string().min(1),
  TIGRIS_STORAGE_BUCKET: z.string().min(1),
  TIGRIS_STORAGE_ENDPOINT: z.string().url().optional(),
});

function envConfig(): TigrisConfig {
  const env = TigrisEnv.parse(process.env);
  return {
    accessKeyId: env.TIGRIS_STORAGE_ACCESS_KEY_ID,
    secretAccessKey: env.TIGRIS_STORAGE_SECRET_ACCESS_KEY,
    bucket: env.TIGRIS_STORAGE_BUCKET,
    ...(env.TIGRIS_STORAGE_ENDPOINT && { endpoint: env.TIGRIS_STORAGE_ENDPOINT }),
  };
}

function defaultShellFactory(cfg: TigrisConfig): RawShell {
  return new TigrisShell(cfg) as unknown as RawShell;
}

function bashEscape(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Mount the Tigris bucket as a virtual filesystem and return a handle.
 *
 * The handle's lifecycle is owned by `withMountedBucket` — production
 * callers should use that helper rather than constructing a handle
 * directly. Tool implementations and tests can construct one when they
 * want to bypass the wrapper.
 */
export function mountWikiBucket(
  opts: MountWikiBucketOpts = {},
): WikiBucketHandle {
  const config = opts.config ?? envConfig();
  const resolvedBucket = opts.bucket ?? config.bucket;
  if (!resolvedBucket) {
    throw new Error(
      "mountWikiBucket: bucket name required (set TIGRIS_STORAGE_BUCKET env or pass opts.bucket)",
    );
  }
  const mountPoint = opts.mountPoint ?? MOUNT_POINT;
  const shell = (opts.shellFactory ?? defaultShellFactory)({
    ...config,
    bucket: resolvedBucket,
  });

  let discarded = false;
  const checkLive = () => {
    if (discarded) {
      throw new Error("WikiBucketHandle: already discarded");
    }
  };

  const abs = (path: string): string =>
    path.startsWith("/") ? path : `${mountPoint}/${path}`;

  return {
    async readFile(path) {
      checkLive();
      return shell.engine.readFile(abs(path));
    },
    async writeFile(path, content) {
      checkLive();
      await shell.engine.writeFile(abs(path), content);
    },
    async listDir(path) {
      checkLive();
      const result = await shell.exec(`ls -1 ${bashEscape(abs(path))}`);
      if (result.exitCode !== 0) {
        throw new Error(
          `listDir ${path} failed: ${result.stderr.trim()}`,
        );
      }
      return result.stdout.split("\n").filter((line) => line.length > 0);
    },
    async mkdir(path) {
      checkLive();
      const result = await shell.exec(`mkdir -p ${bashEscape(abs(path))}`);
      if (result.exitCode !== 0) {
        throw new Error(`mkdir ${path} failed: ${result.stderr.trim()}`);
      }
    },
    async exists(path) {
      checkLive();
      const result = await shell.exec(`[ -e ${bashEscape(abs(path))} ]`);
      return result.exitCode === 0;
    },
    async flush() {
      checkLive();
      await shell.flush(mountPoint);
    },
    async discard() {
      checkLive();
      discarded = true;
      // The buffer is abandoned with the shell instance — agent-shell
      // exposes no explicit discard; not flushing IS discarding.
    },
  };
}

export interface WithMountedBucketOpts extends MountWikiBucketOpts {
  /** Inject a pre-built handle (for tests). Bypasses mountWikiBucket. */
  handle?: WikiBucketHandle;
}

/**
 * Mount the bucket, run `fn(shell)`, `flush()` on clean return, `discard()`
 * on throw, always rethrow.
 *
 * **This is the load-bearing rollback mechanism.** When `fn` throws, the
 * in-memory buffer is dropped and the live tree is byte-for-byte unchanged.
 */
export async function withMountedBucket<T>(
  fn: (shell: WikiBucketHandle) => Promise<T>,
  opts: WithMountedBucketOpts = {},
): Promise<T> {
  const shell = opts.handle ?? mountWikiBucket(opts);
  try {
    const result = await fn(shell);
    await shell.flush();
    return result;
  } catch (e) {
    await shell.discard();
    throw e;
  }
}
