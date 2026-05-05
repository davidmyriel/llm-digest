/**
 * Slack delivery helper. Used by ingest.ts and (in Step 10) digest.ts.
 *
 * v1 is Slack-only by design (notify.yml schema is multi-channel for v2,
 * but we only implement the Slack path here). See `project_v1_scope.md`
 * memory + TIGRIS_FEATURES.md.
 */

export interface ShareError extends Error {
  readonly status?: number;
}

class ShareErrorImpl extends Error {
  override name = "ShareError" as const;
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
  }
}

export interface PostToSlackOpts {
  /** Override the global fetch (for tests). */
  fetchImpl?: typeof fetch;
}

/**
 * POST a single text message to a Slack incoming-webhook URL. Resolves on
 * 2xx, throws ShareError on anything else.
 *
 * The body is the simple `{ text }` payload Slack's incoming-webhook
 * endpoint expects — no blocks, no attachments. v1 keeps the surface tiny.
 */
export async function postToSlack(
  webhookUrl: string,
  text: string,
  opts: PostToSlackOpts = {},
): Promise<void> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const response = await fetchFn(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
  });
  if (!response.ok) {
    throw new ShareErrorImpl(
      `Slack webhook returned ${response.status} ${response.statusText}`,
      response.status,
    );
  }
}
