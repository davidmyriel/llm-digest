import { describe, expect, it, vi } from "vitest";
import { postToSlack } from "./share";

describe("postToSlack", () => {
  it("POSTs JSON { text } to the webhook URL", async () => {
    const fakeFetch = vi.fn(
      async () => new Response(null, { status: 200 }),
    ) as unknown as typeof fetch;
    await postToSlack("https://hooks.slack.test/AAA/BBB", "hello", {
      fetchImpl: fakeFetch,
    });
    expect(fakeFetch).toHaveBeenCalledOnce();
    const [url, init] = vi.mocked(fakeFetch).mock.calls[0]!;
    expect(url).toBe("https://hooks.slack.test/AAA/BBB");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(init?.body as string)).toEqual({ text: "hello" });
  });

  it("throws on non-2xx response", async () => {
    const fakeFetch = vi.fn(
      async () =>
        new Response("rejected", {
          status: 403,
          statusText: "Forbidden",
        }),
    ) as unknown as typeof fetch;
    await expect(
      postToSlack("https://hooks.slack.test/x", "hi", {
        fetchImpl: fakeFetch,
      }),
    ).rejects.toThrow(/403/);
  });
});
