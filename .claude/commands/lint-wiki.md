# /lint-wiki

STUB — Claude Code: fill in per `PLAN.md` Step 8 and `CLAUDE.md`.

## Purpose

Verify wiki health. **This command is read-only — it must not modify any files.** It exists so the runner can decide whether to roll back.

## Checks

For each `wiki/**/*.md`:

- **Critical** — page has invalid `type:` frontmatter; required sections missing per page type; broken `[[wiki-links]]` to non-existent pages; provenance violation (claim with no source link).
- **Warning** — orphan page (nothing links here); stale page (>30 days unchanged but newer sources reference it); unresolved contradiction with no Disputed section; very long page (>1500 words) that should be split.
- **Note** — kebab-case violation; missing date in source-summary frontmatter; bidirectional link missing on one side only.

## Output

JSON to stdout:

```json
{
  "summary": { "critical": 0, "warning": 3, "note": 12 },
  "issues": [
    { "severity": "critical|warning|note", "page": "wiki/...", "rule": "...", "detail": "..." }
  ]
}
```

The runner inspects `summary.critical`. Any value > 0 triggers rollback.

