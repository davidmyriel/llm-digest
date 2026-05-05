import { Readability } from "@mozilla/readability";
import { JSDOM } from "jsdom";
import { z } from "zod";
import type { WikiBucketHandle } from "./shell";

/**
 * Failures from tool input validation or implementation. Distinct from
 * StorageError (Tigris SDK) and shell errors.
 *
 * The agent loop catches these and surfaces them as `tool_result.is_error`
 * blocks so the model can recover. Errors that escape the loop (iteration
 * cap, unexpected runtime error) bubble to `withMountedBucket`, which
 * calls `discard()` and the live tree stays unchanged.
 */
export class ToolError extends Error {
  override name = "ToolError" as const;
}

/**
 * Anthropic-SDK-shaped tool spec. JSON Schema 2020-12 for `input_schema`;
 * structural type to keep the module decoupled from the SDK's deep types.
 */
export interface ToolSpec {
  name: string;
  description: string;
  input_schema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

/** A tool definition + implementation pair. */
export interface Tool {
  spec: ToolSpec;
  impl: (
    input: unknown,
    ctx: { shell: WikiBucketHandle },
  ) => Promise<string>;
}

// ─────────────────────────────────────────────────────────────────────
// Path-safety helpers
// ─────────────────────────────────────────────────────────────────────

/**
 * Reject paths with `..` segments and require a known prefix. Tool inputs
 * are model-generated; even if we trust the model, defense-in-depth is
 * cheap.
 */
function assertPathPrefix(path: string, prefix: string, toolName: string) {
  if (path.includes("..")) {
    throw new ToolError(`${toolName}: path may not contain '..': ${path}`);
  }
  if (!path.startsWith(prefix)) {
    throw new ToolError(`${toolName}: path must start with ${prefix}: ${path}`);
  }
}

// ─────────────────────────────────────────────────────────────────────
// Frontmatter validators per page type (CLAUDE.md schema)
// ─────────────────────────────────────────────────────────────────────

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD");

const sourceSummaryFrontmatter = z.object({
  type: z.literal("source-summary"),
  source: z.string(),
  title: z.string(),
  url: z.url(),
  published: isoDate,
  ingested: isoDate,
});

const entityFrontmatter = z.object({
  type: z.literal("entity"),
  "entity-type": z.enum([
    "person",
    "organization",
    "product",
    "model",
    "dataset",
    "paper",
    "place",
  ]),
  created: isoDate,
  "last-updated": isoDate,
});

const conceptFrontmatter = z.object({
  type: z.literal("concept"),
  created: isoDate,
  "last-updated": isoDate,
});

const digestFrontmatter = z.object({
  type: z.literal("digest"),
  date: isoDate,
  "sources-ingested": z.number().int().nonnegative(),
  "pages-updated": z.number().int().nonnegative(),
  "pages-created": z.number().int().nonnegative(),
  "contradictions-surfaced": z.number().int().nonnegative(),
});

const wikiFrontmatter = z.discriminatedUnion("type", [
  sourceSummaryFrontmatter,
  entityFrontmatter,
  conceptFrontmatter,
  digestFrontmatter,
]);

/** Render a JS object as YAML frontmatter (the subset used in CLAUDE.md). */
function renderFrontmatter(fm: Record<string, unknown>): string {
  const lines = ["---"];
  for (const [key, value] of Object.entries(fm)) {
    if (typeof value === "string") {
      // Quote values that contain colons or start with a quote/dash.
      const needsQuote = /[:#"'\n]|^\s|\s$|^-/.test(value);
      lines.push(`${key}: ${needsQuote ? JSON.stringify(value) : value}`);
    } else {
      lines.push(`${key}: ${String(value)}`);
    }
  }
  lines.push("---");
  return lines.join("\n");
}

// ─────────────────────────────────────────────────────────────────────
// Tool: read_source
// ─────────────────────────────────────────────────────────────────────

const readSourceInput = z.object({
  path: z.string().min(1),
});

export const readSource: Tool = {
  spec: {
    name: "read_source",
    description:
      "Read a previously-saved source file from `sources/`. Returns the file contents.",
    input_schema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Path to the source file, relative to the bucket root. Must start with 'sources/'.",
        },
      },
      required: ["path"],
    },
  },
  async impl(input, { shell }) {
    const parsed = readSourceInput.safeParse(input);
    if (!parsed.success) {
      throw new ToolError(`read_source: ${parsed.error.message}`);
    }
    assertPathPrefix(parsed.data.path, "sources/", "read_source");
    return shell.readFile(parsed.data.path);
  },
};

// ─────────────────────────────────────────────────────────────────────
// Tool: write_source
// ─────────────────────────────────────────────────────────────────────

const writeSourceInput = z.object({
  path: z.string().min(1),
  content: z.string(),
});

export const writeSource: Tool = {
  spec: {
    name: "write_source",
    description:
      "Save a fetched-and-cleaned source under `sources/articles/`. The path must be inside `sources/articles/`. Sources are immutable — a path that already exists is overwritten only if you really mean to replace.",
    input_schema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Path to write, relative to the bucket root. Must start with 'sources/articles/'. Convention: 'sources/articles/<YYYY-MM-DD>-<slug>.md'.",
        },
        content: {
          type: "string",
          description: "The cleaned markdown body of the source.",
        },
      },
      required: ["path", "content"],
    },
  },
  async impl(input, { shell }) {
    const parsed = writeSourceInput.safeParse(input);
    if (!parsed.success) {
      throw new ToolError(`write_source: ${parsed.error.message}`);
    }
    assertPathPrefix(parsed.data.path, "sources/articles/", "write_source");
    const dir = parsed.data.path.replace(/\/[^/]+$/, "");
    await shell.mkdir(dir);
    await shell.writeFile(parsed.data.path, parsed.data.content);
    return `wrote ${parsed.data.path} (${parsed.data.content.length} bytes)`;
  },
};

// ─────────────────────────────────────────────────────────────────────
// Tool: read_wiki_page
// ─────────────────────────────────────────────────────────────────────

const readWikiPageInput = z.object({
  path: z.string().min(1),
});

export const readWikiPage: Tool = {
  spec: {
    name: "read_wiki_page",
    description:
      "Read an existing wiki page. Returns the file contents (frontmatter + body) or an error if the page doesn't exist.",
    input_schema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Path to the wiki page, relative to `wiki/`. Examples: 'concepts/binary-quantization.md', 'people/karpathy.md'.",
        },
      },
      required: ["path"],
    },
  },
  async impl(input, { shell }) {
    const parsed = readWikiPageInput.safeParse(input);
    if (!parsed.success) {
      throw new ToolError(`read_wiki_page: ${parsed.error.message}`);
    }
    if (parsed.data.path.includes("..")) {
      throw new ToolError(
        `read_wiki_page: path may not contain '..': ${parsed.data.path}`,
      );
    }
    return shell.readFile(`wiki/${parsed.data.path}`);
  },
};

// ─────────────────────────────────────────────────────────────────────
// Tool: write_wiki_page
// ─────────────────────────────────────────────────────────────────────

const writeWikiPageInput = z.object({
  path: z.string().min(1),
  frontmatter: z.record(z.string(), z.unknown()),
  body: z.string(),
});

export const writeWikiPage: Tool = {
  spec: {
    name: "write_wiki_page",
    description:
      "Create or overwrite a wiki page. Frontmatter is validated against the CLAUDE.md schema by `type`: source-summary, entity, concept, or digest. Bad frontmatter throws — the agent loop will surface the error and the live tree stays unchanged if the run can't recover.",
    input_schema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Path to the wiki page, relative to `wiki/`. Examples: 'concepts/binary-quantization.md'.",
        },
        frontmatter: {
          type: "object",
          description:
            "YAML frontmatter for the page. Must include a 'type' field set to one of: source-summary, entity, concept, digest. Required fields per type are defined in CLAUDE.md.",
        },
        body: {
          type: "string",
          description:
            "The markdown body of the page (everything after the frontmatter).",
        },
      },
      required: ["path", "frontmatter", "body"],
    },
  },
  async impl(input, { shell }) {
    const parsed = writeWikiPageInput.safeParse(input);
    if (!parsed.success) {
      throw new ToolError(`write_wiki_page: ${parsed.error.message}`);
    }
    if (parsed.data.path.includes("..")) {
      throw new ToolError(
        `write_wiki_page: path may not contain '..': ${parsed.data.path}`,
      );
    }
    const fm = wikiFrontmatter.safeParse(parsed.data.frontmatter);
    if (!fm.success) {
      throw new ToolError(
        `write_wiki_page: frontmatter fails CLAUDE.md schema — ${fm.error.message}`,
      );
    }
    const fullPath = `wiki/${parsed.data.path}`;
    const dir = fullPath.replace(/\/[^/]+$/, "");
    await shell.mkdir(dir);
    const content = `${renderFrontmatter(fm.data as Record<string, unknown>)}\n\n${parsed.data.body}`;
    await shell.writeFile(fullPath, content);
    return `wrote ${fullPath} (${content.length} bytes)`;
  },
};

// ─────────────────────────────────────────────────────────────────────
// Tool: list_wiki
// ─────────────────────────────────────────────────────────────────────

const listWikiInput = z.object({
  prefix: z.string().optional(),
});

export const listWiki: Tool = {
  spec: {
    name: "list_wiki",
    description:
      "List wiki pages, optionally under a subdirectory. Returns one filename per line.",
    input_schema: {
      type: "object",
      properties: {
        prefix: {
          type: "string",
          description:
            "Optional subdirectory under `wiki/` to list. Examples: 'concepts', 'people'. If omitted, lists the top of `wiki/`.",
        },
      },
    },
  },
  async impl(input, { shell }) {
    const parsed = listWikiInput.safeParse(input);
    if (!parsed.success) {
      throw new ToolError(`list_wiki: ${parsed.error.message}`);
    }
    if (parsed.data.prefix && parsed.data.prefix.includes("..")) {
      throw new ToolError(
        `list_wiki: prefix may not contain '..': ${parsed.data.prefix}`,
      );
    }
    const dir = parsed.data.prefix ? `wiki/${parsed.data.prefix}` : "wiki";
    const exists = await shell.exists(dir);
    if (!exists) return "";
    const items = await shell.listDir(dir);
    return items.join("\n");
  },
};

// ─────────────────────────────────────────────────────────────────────
// Tool: fetch_url
// ─────────────────────────────────────────────────────────────────────

const fetchUrlInput = z.object({
  url: z.url(),
});

export interface FetchUrlOpts {
  /** Override Node's fetch (for tests). */
  fetchImpl?: typeof fetch;
}

/**
 * Extract the readable article from an HTML page using Mozilla's Readability
 * (the same algorithm Firefox Reader View uses). Strips nav, footer, ads,
 * comment threads, scripts, and styles. Falls back to body text if
 * Readability can't identify a main article.
 *
 * Why this exists: a real-world HN or news article HTML can be 100k+ tokens
 * (most of which is comments, nav, scripts). After extraction it's typically
 * 2k-10k tokens of just-the-article. Without this, the agent loop's input
 * grows fast and prompt cost balloons.
 */
function extractArticle(html: string, url: string): string {
  const dom = new JSDOM(html, { url });
  const reader = new Readability(dom.window.document);
  const article = reader.parse();
  if (article && article.textContent) {
    const title = article.title ? `# ${article.title}\n\n` : "";
    const byline = article.byline ? `_by ${article.byline}_\n\n` : "";
    return `${title}${byline}${article.textContent.trim()}`;
  }
  // Fallback: body text minus the obvious bloat.
  const body = dom.window.document.body;
  if (!body) return "";
  body
    .querySelectorAll("script, style, noscript, nav, footer, aside")
    .forEach((el) => el.remove());
  return (body.textContent || "").trim();
}

export function makeFetchUrl(opts: FetchUrlOpts = {}): Tool {
  const fetchFn = opts.fetchImpl ?? fetch;
  return {
    spec: {
      name: "fetch_url",
      description:
        "Fetch a URL and return the readable content. For HTML pages, the article body is extracted via Readability — comments, nav, ads, and scripts are stripped. For non-HTML content types, returns the raw body unchanged. Does NOT write anything; call `write_source` if you want to save the result.",
      input_schema: {
        type: "object",
        properties: {
          url: {
            type: "string",
            description:
              "Absolute URL to fetch. Must be http or https.",
          },
        },
        required: ["url"],
      },
    },
    async impl(input) {
      const parsed = fetchUrlInput.safeParse(input);
      if (!parsed.success) {
        throw new ToolError(`fetch_url: ${parsed.error.message}`);
      }
      const response = await fetchFn(parsed.data.url);
      if (!response.ok) {
        throw new ToolError(
          `fetch_url: ${parsed.data.url} returned ${response.status} ${response.statusText}`,
        );
      }
      const contentType = response.headers.get("content-type") ?? "";
      const body = await response.text();
      if (contentType.includes("text/html")) {
        return extractArticle(body, parsed.data.url);
      }
      return body;
    },
  };
}

export const fetchUrl: Tool = makeFetchUrl();

// ─────────────────────────────────────────────────────────────────────
// Tool: save_digest
// ─────────────────────────────────────────────────────────────────────

const saveDigestInput = z.object({
  date: isoDate,
  body: z.string().min(1),
});

export const saveDigest: Tool = {
  spec: {
    name: "save_digest",
    description:
      "Save today's digest page to `wiki/digest/<date>.md`. Call this once near the end of the run, after all sources have been ingested. The body should already include valid CLAUDE.md digest frontmatter at the top.",
    input_schema: {
      type: "object",
      properties: {
        date: {
          type: "string",
          description: "Digest date in YYYY-MM-DD format.",
        },
        body: {
          type: "string",
          description:
            "The full markdown body of the digest page, including frontmatter (--- ... --- block at the top per CLAUDE.md digest schema).",
        },
      },
      required: ["date", "body"],
    },
  },
  async impl(input, { shell }) {
    const parsed = saveDigestInput.safeParse(input);
    if (!parsed.success) {
      throw new ToolError(`save_digest: ${parsed.error.message}`);
    }
    const path = `wiki/digest/${parsed.data.date}.md`;
    await shell.mkdir("wiki/digest");
    await shell.writeFile(path, parsed.data.body);
    return JSON.stringify({ savedTo: path });
  },
};

// ─────────────────────────────────────────────────────────────────────
// Aggregate
// ─────────────────────────────────────────────────────────────────────

/** All v1 tools, in the order the agent loop registers them. */
export const tools: readonly Tool[] = [
  readSource,
  writeSource,
  readWikiPage,
  writeWikiPage,
  listWiki,
  fetchUrl,
  saveDigest,
];
