import { describe, expect, it, vi } from "vitest";
import type { WikiBucketHandle } from "./shell";
import {
  fetchUrl,
  listWiki,
  makeFetchUrl,
  readSource,
  readWikiPage,
  saveDigest,
  ToolError,
  tools,
  writeSource,
  writeWikiPage,
} from "./tools";

// ─────────────────────────────────────────────────────────────────────
// Mock shell handle
// ─────────────────────────────────────────────────────────────────────

function makeMockShell(): WikiBucketHandle & {
  readFile: ReturnType<typeof vi.fn>;
  writeFile: ReturnType<typeof vi.fn>;
  listDir: ReturnType<typeof vi.fn>;
  mkdir: ReturnType<typeof vi.fn>;
  exists: ReturnType<typeof vi.fn>;
  flush: ReturnType<typeof vi.fn>;
  discard: ReturnType<typeof vi.fn>;
} {
  return {
    readFile: vi.fn(async (_path: string) => "stub-content"),
    writeFile: vi.fn(async (_path: string, _content: string) => undefined),
    listDir: vi.fn(async (_path: string) => [] as string[]),
    mkdir: vi.fn(async (_path: string) => undefined),
    exists: vi.fn(async (_path: string) => true),
    flush: vi.fn(async () => undefined),
    discard: vi.fn(async () => undefined),
  };
}

// ─────────────────────────────────────────────────────────────────────
// tools registry
// ─────────────────────────────────────────────────────────────────────

describe("tools registry", () => {
  it("exports all seven v1 tools", () => {
    expect(tools.map((t) => t.spec.name)).toEqual([
      "read_source",
      "write_source",
      "read_wiki_page",
      "write_wiki_page",
      "list_wiki",
      "fetch_url",
      "save_digest",
    ]);
  });

  it("every spec has name, description, and input_schema", () => {
    for (const t of tools) {
      expect(t.spec.name).toBeTruthy();
      expect(t.spec.description.length).toBeGreaterThan(20);
      expect(t.spec.input_schema.type).toBe("object");
    }
  });
});

// ─────────────────────────────────────────────────────────────────────
// read_source
// ─────────────────────────────────────────────────────────────────────

describe("read_source", () => {
  it("reads a path under sources/", async () => {
    const shell = makeMockShell();
    shell.readFile.mockResolvedValueOnce("body");
    const result = await readSource.impl(
      { path: "sources/articles/2026-05-04-foo.md" },
      { shell },
    );
    expect(result).toBe("body");
    expect(shell.readFile).toHaveBeenCalledWith(
      "sources/articles/2026-05-04-foo.md",
    );
  });

  it("rejects path outside sources/", async () => {
    const shell = makeMockShell();
    await expect(
      readSource.impl({ path: "wiki/foo.md" }, { shell }),
    ).rejects.toBeInstanceOf(ToolError);
  });

  it("rejects path with '..'", async () => {
    const shell = makeMockShell();
    await expect(
      readSource.impl({ path: "sources/../etc/passwd" }, { shell }),
    ).rejects.toBeInstanceOf(ToolError);
  });

  it("rejects missing path", async () => {
    const shell = makeMockShell();
    await expect(
      readSource.impl({}, { shell }),
    ).rejects.toBeInstanceOf(ToolError);
  });
});

// ─────────────────────────────────────────────────────────────────────
// write_source
// ─────────────────────────────────────────────────────────────────────

describe("write_source", () => {
  it("creates the parent dir then writes", async () => {
    const shell = makeMockShell();
    await writeSource.impl(
      {
        path: "sources/articles/2026-05-04-foo.md",
        content: "# foo",
      },
      { shell },
    );
    expect(shell.mkdir).toHaveBeenCalledWith("sources/articles");
    expect(shell.writeFile).toHaveBeenCalledWith(
      "sources/articles/2026-05-04-foo.md",
      "# foo",
    );
  });

  it("rejects path outside sources/articles/", async () => {
    const shell = makeMockShell();
    await expect(
      writeSource.impl(
        { path: "sources/other/foo.md", content: "x" },
        { shell },
      ),
    ).rejects.toBeInstanceOf(ToolError);
    expect(shell.writeFile).not.toHaveBeenCalled();
  });

  it("rejects missing content", async () => {
    const shell = makeMockShell();
    await expect(
      writeSource.impl(
        { path: "sources/articles/foo.md" },
        { shell },
      ),
    ).rejects.toBeInstanceOf(ToolError);
  });
});

// ─────────────────────────────────────────────────────────────────────
// read_wiki_page
// ─────────────────────────────────────────────────────────────────────

describe("read_wiki_page", () => {
  it("reads from wiki/<path>", async () => {
    const shell = makeMockShell();
    shell.readFile.mockResolvedValueOnce("page content");
    const result = await readWikiPage.impl(
      { path: "concepts/foo.md" },
      { shell },
    );
    expect(result).toBe("page content");
    expect(shell.readFile).toHaveBeenCalledWith("wiki/concepts/foo.md");
  });

  it("rejects path with '..'", async () => {
    const shell = makeMockShell();
    await expect(
      readWikiPage.impl({ path: "../sources/foo" }, { shell }),
    ).rejects.toBeInstanceOf(ToolError);
  });
});

// ─────────────────────────────────────────────────────────────────────
// write_wiki_page — frontmatter validation is the critical-rollback path
// ─────────────────────────────────────────────────────────────────────

describe("write_wiki_page", () => {
  const validEntityFrontmatter = {
    type: "entity",
    "entity-type": "person",
    created: "2026-05-04",
    "last-updated": "2026-05-04",
  };

  it("writes a valid entity page with rendered frontmatter", async () => {
    const shell = makeMockShell();
    await writeWikiPage.impl(
      {
        path: "people/karpathy.md",
        frontmatter: validEntityFrontmatter,
        body: "# Andrej Karpathy\n\nDetails...",
      },
      { shell },
    );
    expect(shell.mkdir).toHaveBeenCalledWith("wiki/people");
    expect(shell.writeFile).toHaveBeenCalledOnce();
    const [path, content] = shell.writeFile.mock.calls[0]!;
    expect(path).toBe("wiki/people/karpathy.md");
    expect(content).toMatch(/^---\n/);
    expect(content).toContain("type: entity");
    expect(content).toContain("entity-type: person");
    expect(content).toContain("\n---\n\n# Andrej Karpathy");
  });

  it("accepts each of the four page types", async () => {
    const shell = makeMockShell();
    const samples = [
      {
        type: "source-summary",
        source: "sources/articles/2026-05-04-foo.md",
        title: "Foo",
        url: "https://example.com/foo",
        published: "2026-05-04",
        ingested: "2026-05-04",
      },
      {
        type: "entity",
        "entity-type": "model",
        created: "2026-05-04",
        "last-updated": "2026-05-04",
      },
      {
        type: "concept",
        created: "2026-05-04",
        "last-updated": "2026-05-04",
      },
      {
        type: "digest",
        date: "2026-05-04",
        "sources-ingested": 7,
        "pages-updated": 23,
        "pages-created": 4,
        "contradictions-surfaced": 1,
      },
    ];
    for (const fm of samples) {
      await writeWikiPage.impl(
        { path: `t/${fm.type}.md`, frontmatter: fm, body: "x" },
        { shell },
      );
    }
    expect(shell.writeFile).toHaveBeenCalledTimes(4);
  });

  it("throws on unknown type — the critical-schema-violation rollback path", async () => {
    const shell = makeMockShell();
    await expect(
      writeWikiPage.impl(
        {
          path: "x/y.md",
          frontmatter: { type: "made-up-type", foo: "bar" },
          body: "x",
        },
        { shell },
      ),
    ).rejects.toBeInstanceOf(ToolError);
    expect(shell.writeFile).not.toHaveBeenCalled();
  });

  it("throws when entity is missing entity-type", async () => {
    const shell = makeMockShell();
    await expect(
      writeWikiPage.impl(
        {
          path: "x/y.md",
          frontmatter: {
            type: "entity",
            created: "2026-05-04",
            "last-updated": "2026-05-04",
          },
          body: "x",
        },
        { shell },
      ),
    ).rejects.toBeInstanceOf(ToolError);
  });

  it("throws on bad date format in frontmatter", async () => {
    const shell = makeMockShell();
    await expect(
      writeWikiPage.impl(
        {
          path: "x/y.md",
          frontmatter: {
            ...validEntityFrontmatter,
            created: "May 4, 2026",
          },
          body: "x",
        },
        { shell },
      ),
    ).rejects.toBeInstanceOf(ToolError);
  });

  it("rejects path with '..'", async () => {
    const shell = makeMockShell();
    await expect(
      writeWikiPage.impl(
        {
          path: "../sources/foo.md",
          frontmatter: validEntityFrontmatter,
          body: "x",
        },
        { shell },
      ),
    ).rejects.toBeInstanceOf(ToolError);
  });
});

// ─────────────────────────────────────────────────────────────────────
// list_wiki
// ─────────────────────────────────────────────────────────────────────

describe("list_wiki", () => {
  it("lists wiki/ when no prefix", async () => {
    const shell = makeMockShell();
    shell.exists.mockResolvedValueOnce(true);
    shell.listDir.mockResolvedValueOnce(["concepts", "people"]);
    const result = await listWiki.impl({}, { shell });
    expect(shell.listDir).toHaveBeenCalledWith("wiki");
    expect(result).toBe("concepts\npeople");
  });

  it("lists wiki/<prefix> when prefix is given", async () => {
    const shell = makeMockShell();
    shell.exists.mockResolvedValueOnce(true);
    shell.listDir.mockResolvedValueOnce(["foo.md", "bar.md"]);
    await listWiki.impl({ prefix: "concepts" }, { shell });
    expect(shell.listDir).toHaveBeenCalledWith("wiki/concepts");
  });

  it("returns empty string when the directory doesn't exist", async () => {
    const shell = makeMockShell();
    shell.exists.mockResolvedValueOnce(false);
    const result = await listWiki.impl({ prefix: "missing" }, { shell });
    expect(result).toBe("");
    expect(shell.listDir).not.toHaveBeenCalled();
  });

  it("rejects prefix with '..'", async () => {
    const shell = makeMockShell();
    await expect(
      listWiki.impl({ prefix: "../sources" }, { shell }),
    ).rejects.toBeInstanceOf(ToolError);
  });
});

// ─────────────────────────────────────────────────────────────────────
// fetch_url
// ─────────────────────────────────────────────────────────────────────

describe("fetch_url", () => {
  it("extracts article text from HTML — drops nav, footer, scripts", async () => {
    const html = `<!DOCTYPE html>
<html><head><title>Real Article</title></head>
<body>
  <nav><a href="#">Home</a><a href="#">About</a></nav>
  <article>
    <h1>Real Article</h1>
    <p>This is the article body with meaningful content about a topic that the agent would want to summarize. It needs to be long enough that Readability picks it as the main content.</p>
    <p>A second paragraph reinforces that this is the real article and not nav text.</p>
    <p>And a third for good measure — Readability needs a few hundred chars of body to be confident.</p>
  </article>
  <footer>copyright 2026</footer>
  <script>tracking();</script>
</body></html>`;
    const fakeFetch = vi.fn(
      async () =>
        new Response(html, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    ) as unknown as typeof fetch;
    const tool = makeFetchUrl({ fetchImpl: fakeFetch });
    const result = await tool.impl(
      { url: "https://example.com/article" },
      { shell: makeMockShell() },
    );
    expect(result).toContain("article body with meaningful content");
    expect(result).not.toContain("Home");
    expect(result).not.toContain("copyright 2026");
    expect(result).not.toContain("tracking()");
  });

  it("returns raw body for non-HTML content-type", async () => {
    const xml = '<?xml version="1.0"?><rss><channel><title>Feed</title></channel></rss>';
    const fakeFetch = vi.fn(
      async () =>
        new Response(xml, {
          status: 200,
          headers: { "content-type": "application/xml" },
        }),
    ) as unknown as typeof fetch;
    const tool = makeFetchUrl({ fetchImpl: fakeFetch });
    const result = await tool.impl(
      { url: "https://example.com/feed.xml" },
      { shell: makeMockShell() },
    );
    expect(result).toBe(xml);
  });

  it("returns response.text() when no content-type header", async () => {
    const fakeFetch = vi.fn(async () =>
      new Response("plain text body", { status: 200 }),
    ) as unknown as typeof fetch;
    const tool = makeFetchUrl({ fetchImpl: fakeFetch });
    const result = await tool.impl(
      { url: "https://example.com/foo" },
      { shell: makeMockShell() },
    );
    expect(result).toBe("plain text body");
  });

  it("throws on non-OK response", async () => {
    const fakeFetch = vi.fn(async () =>
      new Response("not found", { status: 404, statusText: "Not Found" }),
    ) as unknown as typeof fetch;
    const tool = makeFetchUrl({ fetchImpl: fakeFetch });
    await expect(
      tool.impl(
        { url: "https://example.com/missing" },
        { shell: makeMockShell() },
      ),
    ).rejects.toBeInstanceOf(ToolError);
  });

  it("throws on invalid URL", async () => {
    await expect(
      fetchUrl.impl({ url: "not-a-url" }, { shell: makeMockShell() }),
    ).rejects.toBeInstanceOf(ToolError);
  });
});

// ─────────────────────────────────────────────────────────────────────
// save_digest
// ─────────────────────────────────────────────────────────────────────

describe("save_digest", () => {
  it("writes to wiki/digest/<date>.md and returns { savedTo }", async () => {
    const shell = makeMockShell();
    const digestBody =
      "---\ntype: digest\ndate: 2026-05-04\nsources-ingested: 7\npages-updated: 23\npages-created: 4\ncontradictions-surfaced: 1\n---\n\n## Summary\nstuff";
    const result = await saveDigest.impl(
      { date: "2026-05-04", body: digestBody },
      { shell },
    );
    expect(shell.mkdir).toHaveBeenCalledWith("wiki/digest");
    expect(shell.writeFile).toHaveBeenCalledWith(
      "wiki/digest/2026-05-04.md",
      digestBody,
    );
    expect(JSON.parse(result)).toEqual({
      savedTo: "wiki/digest/2026-05-04.md",
    });
  });

  it("throws on bad date format", async () => {
    const shell = makeMockShell();
    await expect(
      saveDigest.impl({ date: "May 4 2026", body: "x" }, { shell }),
    ).rejects.toBeInstanceOf(ToolError);
  });

  it("throws on empty body", async () => {
    const shell = makeMockShell();
    await expect(
      saveDigest.impl({ date: "2026-05-04", body: "" }, { shell }),
    ).rejects.toBeInstanceOf(ToolError);
  });
});
