import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const API_URL = 'https://en.wikipedia.org/w/api.php';
const USER_AGENT = 'TimelineEventCandidateFetcher/1.0 (https://github.com/kheiligh/timeline)';
const TARGET_COUNT = 100;
const REQUEST_INTERVAL_MS = 1000;
const MAX_RETRIES = 5;
const INITIAL_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 60_000;

const CONTINENTS_SOURCE = new URL('../src/lib/data/continents.ts', import.meta.url);
const EVENTS_DIRECTORY = new URL('../src/lib/data/events/', import.meta.url);
const SLUG_RE = /wikipediaSlug:\s*(['"])(.+?)\1/g;
const CONTINENT_ID_RE = /^\s*id:\s*(['"])([^'"]+)\1\s*,?/gm;

const rootCategoriesByContinent: Record<string, string[]> = {
	africa: ['Category:History of Africa'],
	asia: ['Category:History of Asia'],
	europe: ['Category:History of Europe'],
	'north-america': ['Category:History of North America'],
	'south-america': ['Category:History of South America'],
	oceania: [
		'Category:History of Oceania',
		'Category:History of Australia',
		'Category:History of New Zealand',
		'Category:History of Fiji',
		'Category:History of Papua New Guinea',
		'Category:History of Polynesia',
		'Category:History of Melanesia',
		'Category:History of Micronesia'
	]
};

type CategoryMember = {
	ns: number;
	title: string;
};

type CategoryPage = {
	query: {
		categorymembers: CategoryMember[];
	};
	continue?: Record<string, string>;
};

type Candidate = {
	title: string;
	wikipediaSlug: string;
	category: string;
	url: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

function normalizeSlug(slug: string): string {
	return slug.replaceAll(' ', '_').normalize('NFC').toLocaleLowerCase('en');
}

function readContinentIds(): string[] {
	const source = readFileSync(CONTINENTS_SOURCE, 'utf8');
	const ids = [...source.matchAll(CONTINENT_ID_RE)].map((match) => match[2]);
	if (ids.length === 0) throw new Error(`No continent IDs found in ${fileURLToPath(CONTINENTS_SOURCE)}`);
	return ids;
}

function readExistingSlugs(continentIds: string[]): string[] {
	const slugs: string[] = [];
	for (const id of continentIds) {
		const source = readFileSync(new URL(`${id}.ts`, EVENTS_DIRECTORY), 'utf8');
		for (const match of source.matchAll(SLUG_RE)) slugs.push(match[2]);
	}
	return slugs;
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

async function requestCategoryMembers(
	category: string,
	memberType: 'page' | 'subcat',
	continuation: Record<string, string> = {}
): Promise<CategoryPage> {
	const params = new URLSearchParams({
		action: 'query',
		list: 'categorymembers',
		cmtitle: category,
		cmtype: memberType,
		cmnamespace: memberType === 'page' ? '0' : '14',
		cmlimit: 'max',
		format: 'json',
		formatversion: '2',
		maxlag: '5'
	});
	for (const [key, value] of Object.entries(continuation)) params.set(key, value);

	for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
		const waitMs = lastRequestAt + REQUEST_INTERVAL_MS - Date.now();
		if (lastRequestAt > 0 && waitMs > 0) await sleep(waitMs);
		lastRequestAt = Date.now();

		let response: Response;
		try {
			response = await fetch(`${API_URL}?${params}`, {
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

		if (!isRecord(payload.query) || !Array.isArray(payload.query.categorymembers)) {
			throw new Error('Wikipedia API response is missing category members');
		}

		const categorymembers: CategoryMember[] = [];
		for (const member of payload.query.categorymembers) {
			if (!isRecord(member) || typeof member.ns !== 'number' || typeof member.title !== 'string') {
				throw new Error('Wikipedia API returned a malformed category member');
			}
			categorymembers.push({ ns: member.ns, title: member.title });
		}

		let next: Record<string, string> | undefined;
		if (payload.continue !== undefined) {
			if (!isRecord(payload.continue)) throw new Error('Wikipedia API returned malformed continuation data');
			next = {};
			for (const [key, value] of Object.entries(payload.continue)) {
				if (typeof value !== 'string') {
					throw new Error('Wikipedia API returned malformed continuation data');
				}
				next[key] = value;
			}
		}

		return { query: { categorymembers }, ...(next ? { continue: next } : {}) };
	}

	throw new Error('Wikipedia API request failed after retries');
}

async function* membersOfCategory(
	category: string,
	memberType: 'page' | 'subcat'
): AsyncGenerator<CategoryMember> {
	let continuation: Record<string, string> | undefined;
	do {
		const page = await requestCategoryMembers(category, memberType, continuation);
		yield* page.query.categorymembers;
		continuation = page.continue;
	} while (continuation);
}

async function collectCandidates(
	rootCategories: string[],
	existingSlugs: string[]
): Promise<Candidate[]> {
	const existing = new Set(existingSlugs.map(normalizeSlug));
	const seen = new Set<string>();
	const candidates: Candidate[] = [];
	const addCandidate = (member: CategoryMember, category: string) => {
		if (member.ns !== 0) return;

		const wikipediaSlug = member.title.replaceAll(' ', '_');
		const normalized = normalizeSlug(wikipediaSlug);
		if (existing.has(normalized) || seen.has(normalized)) return;

		seen.add(normalized);
		candidates.push({
			title: member.title,
			wikipediaSlug,
			category,
			url: `https://en.wikipedia.org/wiki/${encodeURIComponent(wikipediaSlug)}`
		});
	};

	for (const rootCategory of rootCategories) {
		for await (const member of membersOfCategory(rootCategory, 'page')) {
			addCandidate(member, rootCategory);
			if (candidates.length === TARGET_COUNT) break;
		}
		if (candidates.length === TARGET_COUNT) break;

		const subcategories: string[] = [];
		for await (const member of membersOfCategory(rootCategory, 'subcat')) {
			if (member.ns === 14) subcategories.push(member.title);
		}

		for (const category of subcategories) {
			for await (const member of membersOfCategory(category, 'page')) {
				addCandidate(member, category);
				if (candidates.length === TARGET_COUNT) break;
			}
			if (candidates.length === TARGET_COUNT) break;
		}

		if (candidates.length === TARGET_COUNT) break;
	}

	return candidates;
}

async function main(): Promise<void> {
	const continentIds = readContinentIds();
	const [continentId, ...extraArgs] = process.argv.slice(2);
	if (!continentId || extraArgs.length > 0 || !continentIds.includes(continentId)) {
		throw new Error(
			`Usage: npm run --silent fetch:events -- <continent-id>\nValid IDs: ${continentIds.join(', ')}`
		);
	}

	const rootCategories = rootCategoriesByContinent[continentId];
	if (!rootCategories) throw new Error(`No Wikipedia categories configured for "${continentId}"`);

	const candidates = await collectCandidates(rootCategories, readExistingSlugs(continentIds));
	process.stdout.write(
		`${JSON.stringify(
			{ continent: continentId, requested: TARGET_COUNT, count: candidates.length, candidates },
			null,
			2
		)}\n`
	);

	if (candidates.length < TARGET_COUNT) {
		console.error(
			`Found ${candidates.length} new candidates for ${continentId}; the root categories and their immediate subcategories were exhausted before reaching ${TARGET_COUNT}.`
		);
	}
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	});
}
