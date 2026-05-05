import { describe, expect, it } from "vitest";
import { buildUserPrompt, formatSlackMessage, generateRunId, isoDate } from "./ingest";

describe("isoDate", () => {
  it("formats a Date as YYYY-MM-DD", () => {
    expect(isoDate(new Date("2026-05-04T12:34:56.789Z"))).toBe("2026-05-04");
  });
});

describe("generateRunId", () => {
  it("formats as YYYY-MM-DDTHH-MM-SS-<uuid8>", () => {
    const runId = generateRunId(new Date("2026-05-04T07:30:15.000Z"));
    expect(runId).toMatch(
      /^2026-05-04T07-30-15-[0-9a-f]{8}$/,
    );
  });

  it("produces unique IDs for the same timestamp", () => {
    const ts = new Date("2026-05-04T07:30:15.000Z");
    const a = generateRunId(ts);
    const b = generateRunId(ts);
    expect(a).not.toBe(b);
    expect(a.slice(0, 19)).toBe(b.slice(0, 19));
  });
});

describe("buildUserPrompt", () => {
  it("includes the date and URL list", () => {
    const prompt = buildUserPrompt("2026-05-04", [
      "https://a.com/1",
      "https://b.com/2",
    ]);
    expect(prompt).toContain("2026-05-04");
    expect(prompt).toContain("https://a.com/1");
    expect(prompt).toContain("https://b.com/2");
    expect(prompt).toContain("(2)");
  });

  it("instructs the agent on the workflow + final save_digest call", () => {
    const prompt = buildUserPrompt("2026-05-04", ["https://a.com/1"]);
    expect(prompt).toContain("fetch_url");
    expect(prompt).toContain("write_source");
    expect(prompt).toContain("write_wiki_page");
    expect(prompt).toContain("save_digest");
    expect(prompt).toContain("CLAUDE.md");
  });

  it("references conflict-handling rules from CLAUDE.md", () => {
    const prompt = buildUserPrompt("2026-05-04", ["https://a.com/1"]);
    expect(prompt).toMatch(/contradict/i);
  });
});

describe("formatSlackMessage", () => {
  it("includes the date, count, and URL", () => {
    const msg = formatSlackMessage("2026-05-04", "https://example.com/d", 7);
    expect(msg).toContain("2026-05-04");
    expect(msg).toContain("7");
    expect(msg).toContain("https://example.com/d");
    expect(msg).toContain("sources");
  });

  it("uses singular when count is 1", () => {
    expect(formatSlackMessage("2026-05-04", "x", 1)).toContain("1 new source ");
  });
});
