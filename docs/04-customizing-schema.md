# Customizing `CLAUDE.md` for your domain

The schema in `CLAUDE.md` is the most important file in the repo for wiki quality. It defines what page types exist, what fields they require, and how cross-references work. The agent reads it as the system prompt for every run.

## What you can change without breaking anything

**Entity types** under `entity-type:` (line 50 of the v1 `CLAUDE.md`). The default list is `person | organization | product | model | dataset | paper | place`. Edit this list to fit your subject. Each entity becomes a directory under `wiki/`.

**Concept categories** — the v1 schema has a single `concepts/` directory. If your domain has obvious sub-categories (e.g., "techniques" vs "debates"), split them: change the path convention `wiki/concepts/<slug>.md` to `wiki/<category>/<slug>.md` and document the categories.

**Body sections** per page type. The defaults (`Identity`, `Key facts`, `Timeline`, `Connections`, `Open questions`) are what makes the wiki useful for tracking entities over time. Add or remove based on what you actually want to look at. If you're tracking ML models, you almost certainly want `Benchmark results` as a section.

**Frontmatter fields**. The required ones (`type`, `created`, `last-updated`, etc.) are validated by `scripts/lib/tools.ts`'s frontmatter validators. If you add new required fields to `CLAUDE.md`, you must also update the corresponding zod schema in `tools.ts` — otherwise the agent will write them but no enforcement will happen.

**Conflict-handling rules**. The v1 rule is "both claims belong on the page." If you'd rather have the agent pick a winner based on source recency, document that and adjust accordingly.

## What you should NOT change without thinking carefully

**The four page types** (`source-summary`, `entity`, `concept`, `digest`). The validators in `tools.ts` are a discriminated union on `type`. If you add a fifth page type without updating `tools.ts`, the validator throws and the run rolls back. If you remove one, the agent won't know how to write that kind of page anymore.

**The folder map** (`sources/`, `inbox/`, `wiki/`). The tool implementations have these paths hardcoded. If you want to rename `sources/` to `raw/`, update both `CLAUDE.md` and `tools.ts`.

**The project rule**. "Don't pitch tools" applies to wiki content too. If you remove this rule, the agent may slip into marketing-flavored summaries.

## Worked example 1 — vector-search news

Domain: tracking the vector-search / embeddings field. New papers, new vendors, new benchmark results.

Edits to `CLAUDE.md`:

```yaml
# entity-type list
entity-type: paper | model | vendor | dataset | benchmark
```

Replace the default `Identity / Key facts / Timeline / Connections / Open questions` with:

```markdown
**Sections (entity)**: Identity; Architecture (for models); Pricing (for vendors);
Benchmark results (table: benchmark, metric, score, source); Timeline; Connections; Open questions.
```

Add a `benchmarks/` directory and a corresponding entity-type. Update `tools.ts`'s `entityFrontmatter` schema to include `entity-type: z.enum(["paper", "model", "vendor", "dataset", "benchmark"])`.

Concept categories worth splitting:
- `wiki/techniques/` — quantization, HNSW, IVF, etc.
- `wiki/debates/` — open vs. proprietary, dense vs. sparse, etc.

## Worked example 2 — ML papers reading log

Domain: keeping up with arXiv. Mostly papers and the people behind them.

Edits to `CLAUDE.md`:

```yaml
# entity-type list (drop product, place; keep paper, model, dataset; add author, lab)
entity-type: paper | model | dataset | author | lab
```

Add a `Methods` and `Critique` section to the entity page schema. The agent already knows how to extract methods from arXiv abstracts; making it explicit in the schema means it won't forget.

Source-summary slug convention: include the arXiv ID. `wiki/papers/2403.12345-binary-quantization.md` makes search easy.

## Worked example 3 — personal reading log

Domain: book + article reading log. Less academic, more diverse.

Edits to `CLAUDE.md`:

```yaml
# entity-type list (very different from the default)
entity-type: book | article | author | topic | quote
```

Add a `Quotes` section to entity pages — for a reading log, the agent should be capturing memorable quotes with source links. Drop the `Timeline` section if it doesn't matter for your sources.

Consider a `wiki/quotes/` directory with one file per memorable quote, cross-linked back to the source. The agent will populate it if you write `Quotes` into the entity-page schema with examples.

## Updating the validators

After editing `CLAUDE.md`, walk through `scripts/lib/tools.ts` and verify that the zod schemas under `entityFrontmatter`, `conceptFrontmatter`, etc. match. Specifically:

- If you change `entity-type`'s allowed values, update the `z.enum([...])` literal.
- If you add a required field, add it to the relevant `z.object({...})`.
- If you split concept categories or add a new page type, update the `wikiFrontmatter` discriminated union.

Run `npm test` after edits. The `write_wiki_page` test ("rejects on unknown type") should still pass; if you've added a new type, add a test asserting the new type is accepted.

## Tightening or relaxing rollback strictness

A stricter validator throws on more inputs. A throw bubbles out of `withMountedBucket`, agent-shell calls `discard`, the bucket is unchanged. Three knobs:

1. **Add required frontmatter fields** in `tools.ts` to require more from each page.
2. **Add path-shape constraints** beyond the v1 defaults (e.g., require entity slugs to be lowercase-kebab-case).
3. **Validate the body** for required sections (the v1 validator only checks frontmatter).

Strictness is a trade-off: stricter rules mean fewer partial wikis but more frequent rollbacks during the seeding period. Loosen during the first week; tighten as the wiki stabilizes.

## What next

- [`05-adding-feeds.md`](./05-adding-feeds.md) — once the schema is right, the next step is feeding the agent good sources.
- [`08-anatomy-of-the-loop.md`](./08-anatomy-of-the-loop.md) — to understand exactly when and where these schema rules get enforced.
