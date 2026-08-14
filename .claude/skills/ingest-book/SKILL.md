---
name: ingest-book
description: Onboard a book (HTML/EPUB/PDF/TXT/MD) into Babel Book Buddy's library — ingest it, read it back, and fix what's wrong. Use when the user wants to add, import, ingest, onboard, or convert a book/document, asks why a book isn't showing in the library, reports that a specific book renders wrong (text running off the page, chapters not split, bad titles), or wants to (re)build the bundled sample book.
---

# Onboard a book into Babel Book Buddy

Books are not read live by the app. A **build-time** step normalizes a source file
into the document model and writes static JSON under `public/data/books/<id>/`, which
the app then loads.

Ingestion succeeds on almost anything, so a bad import doesn't announce itself — it
shows up later as a chapter that never splits, or as text running off the edge of the
page on a phone. Don't call a book done at step 1; read some of it.

## Prerequisites

- `npm install` has been run.
- For Chinese books (`--lang zh`), the dictionary must exist: run `npm run build:dict:zh`
  (or `npm run seed`) once. Ingestion itself does not need the dictionary, but the
  reader's tap-to-define will be empty without it.

## Steps

1. **Run the ingest CLI** (note the `--` so npm forwards the flags):

   ```bash
   npm run ingest -- <path/to/file> --lang <code> [--id slug] [--title "T"] [--author "A"]
   ```

   Or call the script directly: `node scripts/ingest.mjs <file> --lang <code> ...`

   - `--lang` selects the language code. `zh` (or `zh-*`) enables CC-CEDICT +
     longest-match segmentation; any other code uses whitespace tokenizing and relies
     on the AI for definitions. Defaults to `en`.
   - `--id` is the slug / output directory and library key. Defaults to a slug of the
     title. **Re-ingesting with the same `--id` overwrites that book** (and its index
     entry) — use this to update a book.
   - `--title` / `--author` default to the filename / empty.
   - `--profile <name>` (optional) applies a book-specific extraction profile from
     `scripts/profiles/book/<name>.mjs` for export quirks one book has (e.g. `shediao`
     strips a stray anchor placeholder from chapter titles). Language-level chapter
     detection comes from `--lang` automatically and needs no profile. See
     `scripts/profiles/` (base ← language ← book).

2. **Confirm the output.** Success prints a summary and the path. Files land in
   `public/data/books/<id>/` (`book.json`, `chunks.json`, `assets/`) and the book is
   added to `public/data/books/index.json` (the library list).

3. **Refresh the app** (`npm run dev` if not running) — the book appears in the
   library. No rebuild needed; data is static and loaded at runtime.

4. **Read a few pages at phone width** (~360px, paged mode) and skim the table of
   contents. The reader is a fixed-height CSS-column layout, so content problems
   surface as layout problems there long before they do on a desktop window.

   | What you see | Means | Fix |
   | --- | --- | --- |
   | Text runs off the right edge of the page | Something in the chapter is one unbreakable token wide enough to set the reader's min-content width — typically a scene break typed as a run of dashes. | A per-book fixup script (below) |
   | The whole book is one or two enormous chapters | Chapter headings weren't recognised. | Teach `scripts/profiles/lang/<code>.mjs` the heading pattern, re-ingest |
   | TOC entries are sentences of body text | Sections carry no heading, so titles fell back to their first line. | Same as above — it's the same `isChapterHeading` hook |
   | Blank pages, or the assistant can't quote the book | Extraction largely failed (common with PDFs). | Try a different source format |

## Supported formats & limits

- `.html` `.htm` `.xhtml`, `.epub`, `.pdf`, `.txt` `.text` `.md`.
- EPUB/HTML extract cleanly (including images). **PDF is best-effort** — layout is
  reconstructed heuristically; scanned/image-only PDFs yield no text (OCR is not
  supported) and ingestion will error with "No content extracted."
- Output is gitignored (`public/data/books/`); books are regenerated, not committed.

## Examples

```bash
# Rebuild the bundled sample (what `npm run seed` does after build:dict:zh):
node scripts/ingest.mjs "books/射雕英雄传-金庸-converted.html" --lang zh --profile shediao --id shediao --title "射雕英雄传" --author "金庸"

# English EPUB:
node scripts/ingest.mjs path/to/hamlet.epub --lang en --title "Hamlet" --author "Shakespeare"

# A plain-text Bible with a custom id:
node scripts/ingest.mjs path/to/bible.txt --lang en --id kjv --title "KJV Bible"
```

## Per-book fixups

Some exports carry damage no adapter should learn: 庆余年 draws scene breaks by
typing 23 em-dashes as a paragraph. Those get **one script per book** under
`scripts/books/<id>.mjs`, encoding that book's quirks and nothing else — don't
generalize one book's damage into a shared tool.

These are gitignored (like `scripts/profiles/book/`) and live only on the machine
that has the source. `scripts/books/qing-yu-nian.mjs [--dry]` is the worked example
there; follow its shape:

- Edit the **ingest output** in `public/data/books/<id>/`, not the source.
- Convert blocks **in place, never adding or removing them** — block indices are
  what saved progress and bookmarks are keyed on.
- Rebuild `chunks.json` with `buildChunks` if any text changed, or retrieval will
  still serve the old text.
- Stay idempotent, and support `--dry`.
- **Re-run it after re-ingesting that book** — ingestion overwrites its work.

## Where fixes belong

- **Format quirks** (how HTML/EPUB/PDF/TXT is walked) → `scripts/extract/*.mjs`.
- **Language conventions** (what a chapter heading looks like in this language) →
  `scripts/profiles/lang/<code>.mjs`.
- **One book's export quirks** (a stray anchor in every title) →
  `scripts/profiles/book/<name>.mjs` + `--profile <name>`. These are gitignored and
  live only on the machine that has the source.
- **Content the reader can't lay out** (typed rules) → `scripts/books/<id>.mjs`.
- Not in the app: the reader is format-agnostic by design.

## Notes

- To add a brand-new language (not just a book in an existing one), the tokenizer/
  dictionary seam may need extending first — see the `add-language` skill.
