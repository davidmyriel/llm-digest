# /ingest-batch

STUB — Claude Code: fill in per `PLAN.md` Step 8 and the schema in `CLAUDE.md`.

## Purpose

Ingest a list of URLs in a single pass. This is what the daily cron uses.

## Inputs

- `urls`: a JSON array of URLs to ingest. Provided as a command argument or via stdin.

## Behavior

For each URL:

1. Fetch and clean the article body. Save to `sources/articles/<YYYY-MM-DD>-<slug>.md` with frontmatter (`url`, `title`, `published`, `ingested`, `author`).
2. Identify entities (people, organizations, products, models, datasets, papers, places) and concepts (ideas, techniques, terms, debates) referenced in the article.
3. For each entity, decide:
   - If a `wiki/<entity-type>/<slug>.md` page exists, extend it per `CLAUDE.md` rules (add to Key facts, Timeline, Connections; cite the new source).
   - If not, and this is the second-or-later mention across sources, create the page.
   - If this is the first mention, do not create a page; reference it in the source summary's Connections section only.
4. Same logic for concept pages.
5. Surface any contradictions with prior claims on existing pages — do not overwrite, append per `CLAUDE.md` conflict-handling rules.
6. Produce a source summary at `wiki/sources/<YYYY-MM-DD>-<slug>.md` per the schema.
7. Cross-link all touched pages bidirectionally.

## Failure handling

A single article failing (404, parse error, content too short) is a soft failure. Log it and continue with the next URL.

A schema violation (cannot satisfy `CLAUDE.md` rules) is a hard failure. Stop the batch, return a non-zero exit, let the runner roll back.

## Output

JSON to stdout:

```json
{
  "ingested": ["url1", "url2", ...],
  "skipped": [{ "url": "...", "reason": "..." }],
  "pages_created": ["wiki/..."],
  "pages_updated": ["wiki/..."],
  "contradictions": [{ "page": "wiki/...", "claim_a_source": "...", "claim_b_source": "..." }]
}
```

This output is consumed by `/compile-digest`.
