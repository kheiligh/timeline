// Fetches Wikipedia article intro excerpts for a batch of titles, throttled.
// Usage:
//   npm run fetch:excerpts -- "Title A" "Title B" ...
// Outputs JSON: [{ title, slug, excerpt }] with the intro text (<=1500 chars each).
// Exits non-zero if the API keeps failing. Titles with no article are skipped (logged to stderr).
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const API_URL = 'https://en.wikipedia.org/w/api.php';
const USER_AGENT = 'TimelineEventExcerptFetcher/1.0 (https://github.com/kheiligh/timeline)';
const REQUEST_INTERVAL_MS = 1000;
const MAX_RETRIES = 5;
const INITIAL_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 60_000;
const BATCH_SIZE = 50; // titles param caps at 50 per request
const EXCERPT_CHAR_LIMIT = 1500;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

function parseRetryAfter(value: string | null, attempt: number): number {
	if (value !== null) {
		const seconds = Number(value);
		if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;

		const retryAt = Date.parse(value);
		if (!Number.isNaN(retryAt)) return Math.max(0, retryAt - Date.now());
	}
	return Math.min(MAX_BACKOFF_MS, INITIAL_BACKOFF_MS * 2 ** attempt);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let lastRequestAt = 0;

type ExcerptPage = {
	title: string;
	slug: string;
	excerpt: string;
};

async function requestExcerpts(titles: string[]): Promise<ExcerptPage[]> {
	const body = new URLSearchParams({
		action: 'query',
		prop: 'extracts',
		exintro: '1',
		explaintext: '1',
		titles: titles.join('|'),
		format: 'json',
		formatversion: '2',
		maxlag: '5'
	});

	for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
		const waitMs = lastRequestAt + REQUEST_INTERVAL_MS - Date.now();
		if (lastRequestAt > 0 && waitMs > 0) await sleep(waitMs);
		lastRequestAt = Date.now();

		let response: Response;
		try {
			response = await fetch(API_URL, {
				method: 'POST',
				body,
				headers: { 'User-Agent': USER_AGENT },
				signal: AbortSignal.timeout(30_000)
			});
		} catch (error) {
			if (attempt === MAX_RETRIES - 1) {
				throw new Error('Wikipedia API request failed after retries', { cause: error });
			}
			await sleep(parseRetryAfter(null, attempt));
			continue;
		}

		if (response.status === 429 || response.status === 503) {
			if (attempt === MAX_RETRIES - 1) {
				throw new Error(`Wikipedia API returned HTTP ${response.status} after retries`);
			}
			await sleep(parseRetryAfter(response.headers.get('retry-after'), attempt));
			continue;
		}
		if (!response.ok) throw new Error(`Wikipedia API returned HTTP ${response.status}`);

		const payload: unknown = await response.json();
		if (!isRecord(payload)) throw new Error('Wikipedia API returned an invalid response');

		if (isRecord(payload.error)) {
			const code = typeof payload.error.code === 'string' ? payload.error.code : 'unknown';
			const info = typeof payload.error.info === 'string' ? payload.error.info : 'No details provided';
			if (code === 'maxlag' || code === 'ratelimited' || code === 'readonly') {
				if (attempt === MAX_RETRIES - 1) {
					throw new Error(`Wikipedia API error ${code} after retries: ${info}`);
				}
				await sleep(parseRetryAfter(response.headers.get('retry-after'), attempt));
				continue;
			}
			throw new Error(`Wikipedia API error ${code}: ${info}`);
		}

		if (!isRecord(payload.query) || !Array.isArray(payload.query.pages)) {
			throw new Error('Wikipedia API response is missing pages');
		}

		const results: ExcerptPage[] = [];
		for (const page of payload.query.pages) {
			if (!isRecord(page) || typeof page.title !== 'string') {
				throw new Error('Wikipedia API returned a malformed page');
			}
			if (page.missing === true || page.invalid === true) {
				console.error(`  Skipping missing/invalid page: ${page.title}`);
				continue;
			}
			const excerpt = typeof page.extract === 'string' ? page.extract : '';
			if (excerpt.trim() === '') {
				console.error(`  Skipping page with empty excerpt: ${page.title}`);
				continue;
			}
			results.push({
				title: page.title,
				slug: page.title.replaceAll(' ', '_'),
				excerpt: excerpt.slice(0, EXCERPT_CHAR_LIMIT)
			});
		}
		return results;
	}

	throw new Error('Wikipedia API request failed after retries');
}

async function main(): Promise<void> {
	const titles = process.argv.slice(2);
	if (titles.length === 0) {
		throw new Error('Usage: npm run fetch:excerpts -- "Title A" "Title B" ...');
	}

	const collected: ExcerptPage[] = [];
	for (let i = 0; i < titles.length; i += BATCH_SIZE) {
		const batch = titles.slice(i, i + BATCH_SIZE);
		collected.push(...(await requestExcerpts(batch)));
		if (i + BATCH_SIZE < titles.length) await sleep(REQUEST_INTERVAL_MS);
	}

	process.stdout.write(`${JSON.stringify(collected, null, 2)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	});
}