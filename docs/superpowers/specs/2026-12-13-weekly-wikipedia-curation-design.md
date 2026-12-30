# Weekly Wikipedia Curation Job — Design

Date: 2026-12-13
Status: approved design, pending implementation

## Problem

The timeline project (~780 curated events across six continents) needs a recurring
pipeline that discovers new events from Wikipedia and lands them in the project
automatically, every Monday at 9AM, with ~50 new events per continent. The job must
respect Wikipedia API rate limits and must not require interactive credentials.

## Constraints discovered during design

- **Wikipedia API needs no credentials.** Anonymous access is allowed; only a
  descriptive User-Agent is required. API keys/OAuth only matter for higher rate
  limits, which this volume does not reach.
- **Throttling already exists** in `scripts/fetch-event-candidates.ts` (1s interval
  between requests, `maxlag=5`, Retry-After + exponential backoff, retry on
  429/503/maxlag/ratelimited/readonly). The new pipeline reuses this pattern.
- **`git commit` works unattended**: `commit.gpgsign` is unset, the last commit is
  unsigned, the `pre-commit`/`commit-msg` hooks self-skip (no
  `.pre-commit-config.yaml`), and `user.name`/`user.email` are configured.
- **`git push` does not work unattended**: ssh-agent has no identities loaded and
  BatchMode push fails with `Permission denied (publickey)`. The SSH key passphrase
  cannot be supplied by an unattended job. → The job commits locally and never pushes.

## Architecture

### Weekly pipeline

An automation fires every Monday 09:00 America/Los_Angeles and sends a
self-contained prompt to this session. The agent then, for each continent
(`africa`, `asia`, `europe`, `north-america`, `south-america`, `oceania`):

1. `npm run fetch:events -- <continent-id>` → up to 100 fresh candidates
   (title, slug, category, url), already deduped against every slug in the project
   and already throttled. `TARGET_COUNT=100` stays as-is; the job curates 50 events
   out of those candidates.
2. Select candidates that correspond to specific dated events (see curation rules).
3. Batch-fetch article intros for the selected candidates via the new helper script
   (`scripts/fetch-article-excerpts.ts`).
4. Curate each selected candidate into a `TimelineEvent` and append it to the
   continent's event file.
5. Append one `unverified` entry per new event to `data/verification-log.json`.
6. Run `npm run validate:data` and `npm run check:slugs -- --since main` (the diff
   works against the working tree, so it runs pre-commit).
7. `git add` **only** `src/lib/data/events/` and `data/verification-log.json`
   (unrelated working-tree WIP stays untouched), commit as
   `Add N curated events (weekly Wikipedia curation)`. Do **not** push; report that
   the commit is local and how to push when ready.

### New helper: `scripts/fetch-article-excerpts.ts`

- npm script: `fetch:excerpts` →
  `node --experimental-strip-types --no-warnings scripts/fetch-article-excerpts.ts`
- Usage: `npm run fetch:excerpts -- "Title A" "Title B" ...`
- API: `action=query`, `prop=extracts`, `explaintext=1`, `exintro=1`,
  `titles=<A|B|...>`, up to 50 titles per request, `format=json`,
  `formatversion=2`, `maxlag=5`. The article intro comes back in the `extract`
  field.
- Throttling: shared 1s minimum interval between requests (same `lastRequestAt`
  pattern as `fetch-event-candidates.ts`), `MAX_RETRIES=5`, backoff 1s → 60s,
  honors `Retry-After`, retries 429/503 and maxlag/ratelimited/readonly error codes.
- User-Agent: `TimelineEventExcerptFetcher/1.0 (https://github.com/kheiligh/timeline)`
- Output: JSON array of `{ title, slug, excerpt }`, excerpt truncated to 1,500
  characters (enough to extract the year and context).

### Curation rules (encoded verbatim in the job prompt)

- **Pick dated events, not topics.** Skip broad articles ("History of X",
  "Timeline of X", list articles, disambiguation pages). Keep specific events:
  battles, treaties, foundations, discoveries, disasters, births/deaths of ideas
  and movements. If fewer than 50 usable candidates exist for a continent, take
  what is available and report the shortfall.
- **IDs**: `<prefix>-<short-slug>` using the file's prefix (`africa-`, `asia-`,
  `europe-`, `na-`, `sa-`, `oceania-`), checked against existing ids to avoid
  collisions.
- **Schema** (as enforced by `scripts/validate-events.ts`): integer `year`
  (negative = BCE, never 0), `endYear > year` when present, description ≤ 3
  sentences grounded in the article intro, `significance` answers "so what?",
  ≥1 tag (reuse the existing tag vocabulary from the continent's file where
  possible), canonical `wikipediaSlug`, `related` only with ids that exist.
- **Verification log**: each new id gets
  `{ status: "unverified", lastChecked: <run date>, note: "Auto-curated from
  Wikipedia candidates on <date>; needs human fact-check.", sources: [article URL] }`.

### Commit/push policy

- Commit locally with a plain `git commit`, staging only the two data paths.
- Never push. Report: "N events committed locally — push when ready
  (`ssh-add` your SSH key, then `git push`)".
- If `validate:data` fails: fix or drop the offending entries; never commit
  invalid data.
- If `check:slugs` finds a redirect or missing page: swap to the canonical title
  or drop that event.
- If the candidate fetch fails after retries: report the failure, commit nothing,
  try again next Monday.

### Automation

Created via `tools.automation.create`:

- `name`: "Weekly Wikipedia curation"
- `trigger`: `{ type: "cron", cron: "0 9 * * 1", tz: "America/Los_Angeles" }`
- `action`: `{ type: "prompt", prompt: <self-contained workflow> }` — sent to the
  creating session, which carries the CLAUDE.md context and repo state. The prompt
  restates the pipeline, curation rules, validation gates, and commit policy so it
  works without this conversation.

## Scope / YAGNI

- No changes to `fetch-event-candidates.ts` (TARGET_COUNT=100 stays).
- No push automation; no SSH agent management.
- No unit tests (the project deliberately has none; validation is by the existing
  scripts plus a manual trial run of the pipeline).
- Volume flag: 50 × 6 = 300 new events per week against ~780 existing is aggressive
  (~40% growth weekly); category pages contain many broad topics that are not
  single dated events, so curation quality may suffer at this volume. The number is
  a one-line change in the job prompt if a smaller quota is preferred later.

## Verification

- Run `fetch:excerpts` once against a handful of real titles to confirm throttling
  and output shape.
- Run the full pipeline once manually as a trial (fetch candidates for one
  continent, curate, validate, commit) before relying on the automation.