# /compile-digest

STUB — Claude Code: fill in per `PLAN.md` Step 8 and `CLAUDE.md`.

## Purpose

Produce today's digest page at `wiki/digest/YYYY-MM-DD.md`.

## Inputs

- `ingest_report`: the JSON output of `/ingest-batch` from this run, passed via stdin or file path.

## Behavior

Generate one digest page per `CLAUDE.md`'s digest schema:

1. **Summary** — 2–3 sentences capturing the day's theme. Reflect what was actually ingested, do not invent.
2. **Sources ingested** — bulleted list with `[[wiki-link]]` to each source summary.
3. **Pages updated** — grouped by entity type. Note what changed.
4. **Contradictions surfaced** — each contradiction with sources and affected page.
5. **Recommended reads** — 1–3 most-significant sources from today.
6. **Open questions** — questions raised today the wiki cannot yet answer.

## Output

The digest file path on stdout:

```
wiki/digest/2026-05-04.md
```

This path is what the runner passes to `presign` for delivery.

