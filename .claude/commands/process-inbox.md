# /process-inbox

STUB — Claude Code: fill in per `PLAN.md` Step 8 and `CLAUDE.md`.

## Purpose

Walk every file in `inbox/`, classify it, integrate it into the wiki, then delete the inbox file.

## Behavior

For each file in `inbox/`:

1. Read the content.
2. Classify into one of: `quick-fact`, `connection`, `question`, `fragment`, `new-page-material`. (Definitions in `CLAUDE.md`.)
3. Integrate per category:
   - `quick-fact`: add to the relevant entity/concept page's Key facts. Cite the inbox file's date.
   - `connection`: add a link or short note on both pages.
   - `question`: file under the relevant page's Open questions section.
   - `fragment`: add to a "Scratch" subsection on the most relevant page, marked unresolved.
   - `new-page-material`: create the new page and seed with the content.
4. Delete the inbox file.
5. If you cannot confidently classify, leave the file in place and log it. Do not guess.

## Output

JSON to stdout:

```json
{
  "processed": [{ "file": "inbox/...", "classification": "...", "destination": "wiki/..." }],
  "deferred": [{ "file": "inbox/...", "reason": "..." }]
}
```

