# Wikipedia Event Candidate Fetcher

## Goal

Provide a command-line script that finds up to 100 new Wikipedia article candidates for one of the timeline's six continents. The output helps a person curate additions; it does not edit the timeline data files or invent incomplete `TimelineEvent` records.

## Interface

Run the script with one continent ID from `src/lib/data/continents.ts`:

```sh
npm run --silent fetch:events -- africa
```

The supported IDs are `africa`, `asia`, `europe`, `north-america`, `south-america`, and `oceania`. The script reads those IDs from `continents.ts` for argument validation. It reads event files named for the IDs from `src/lib/data/events/`.

The `--silent` flag suppresses npm's own output so stdout contains only JSON. Each candidate contains its Wikipedia title, canonical `wikipediaSlug`, source category, and article URL. This output can be redirected to a file for curation. Existing event arrays remain untouched.

## Discovery and deduplication

Use the Wikipedia Action API's `list=categorymembers` query with one configured English Wikipedia root category per continent: `Category:History of Africa`, `Category:History of Asia`, `Category:History of Europe`, `Category:History of North America`, `Category:History of South America`, and `Category:History of Oceania`. Enumerate the root's direct article members and its immediate subcategories, then enumerate article members of those subcategories. Do not traverse deeper. Keep root category names in a local per-continent configuration so they can be adjusted as needed.

Follow API continuation tokens and process categories serially until the selected continent has 100 candidates or the root and its immediate subcategories are exhausted. Request article pages only (namespace 0; no category or file pages) when collecting candidates. Normalize titles and existing `wikipediaSlug` values consistently, and exclude slugs already present in any of the six event arrays. Also de-duplicate candidates found in multiple categories.

Candidates are article leads, not verified historical events. The API does not provide the required `year`, `significance`, and `tags` reliably; people will verify facts and author complete `TimelineEvent` objects before adding them to the appropriate array.

## API etiquette and failures

Use serial requests, a descriptive User-Agent that includes the project URL as contact information, and `maxlag`. Throttle between requests; on HTTP 429/503 or MediaWiki transient/rate-limit errors, honor `Retry-After` when provided and otherwise use bounded exponential backoff. No authentication is needed for these read-only requests.

Reject an invalid continent ID before making network requests and show valid IDs. Fail explicitly on API/network errors or malformed responses. If all configured categories are exhausted before 100 unseen articles are found, report the actual count and return only the candidates found; do not pad or claim the requested batch is complete.

## Validation

- Check argument validation without making network requests.
- Exercise candidate filtering and de-duplication, including pre-existing slugs and overlapping categories.
- Exercise subcategory discovery, continuation, and the 100-item cap with mocked API responses.
- Run the existing data validator and production build.
- Manually run one continent against Wikipedia and inspect the JSON shape, category expansion, and rate-limit behavior.
