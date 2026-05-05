import { describe, expect, it } from "vitest";
import { buildWeeklyPrompt, isoDate, lastNDates } from "./digest";

describe("isoDate", () => {
  it("formats a Date as YYYY-MM-DD", () => {
    expect(isoDate(new Date("2026-05-04T12:34:56.789Z"))).toBe("2026-05-04");
  });
});

describe("lastNDates", () => {
  it("returns the N dates strictly preceding `today`, oldest first", () => {
    expect(lastNDates("2026-05-08", 7)).toEqual([
      "2026-05-01",
      "2026-05-02",
      "2026-05-03",
      "2026-05-04",
      "2026-05-05",
      "2026-05-06",
      "2026-05-07",
    ]);
  });

  it("does not include today", () => {
    const out = lastNDates("2026-05-08", 7);
    expect(out).not.toContain("2026-05-08");
  });

  it("handles month boundaries", () => {
    expect(lastNDates("2026-06-01", 3)).toEqual([
      "2026-05-29",
      "2026-05-30",
      "2026-05-31",
    ]);
  });

  it("returns [] for n=0", () => {
    expect(lastNDates("2026-05-08", 0)).toEqual([]);
  });
});

describe("buildWeeklyPrompt", () => {
  const digests = [
    { date: "2026-05-01", body: "Day 1 content" },
    { date: "2026-05-02", body: "Day 2 content" },
  ];

  it("includes the week-ending date and section header per day", () => {
    const prompt = buildWeeklyPrompt("2026-05-08", digests);
    expect(prompt).toContain("2026-05-08");
    expect(prompt).toContain("## 2026-05-01");
    expect(prompt).toContain("## 2026-05-02");
    expect(prompt).toContain("Day 1 content");
    expect(prompt).toContain("Day 2 content");
  });

  it("specifies the required output sections", () => {
    const prompt = buildWeeklyPrompt("2026-05-08", digests);
    expect(prompt).toMatch(/Major updates/);
    expect(prompt).toMatch(/Cross-week patterns/);
    expect(prompt).toMatch(/Recommended reads/);
  });

  it("instructs the model to write only markdown — no preamble", () => {
    const prompt = buildWeeklyPrompt("2026-05-08", digests);
    expect(prompt).toMatch(/no preamble/);
  });
});
