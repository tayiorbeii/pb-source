import * as cheerio from "cheerio";
import { CheerioAPI } from "cheerio";
import { ContentRating, type Chapter, type ManagedCollection, type SourceManga } from "@paperback/types";

/**
 * Reading-order import for BC, backed by comicbookreadingorders.com.
 *
 * A reading order page lists hundreds of issues in story order. Those are
 * grouped into series (in first-appearance order), each series is matched to
 * a comic on BC via search, and the matched series are exposed to Paperback
 * as a managed library collection. Results are cached in stateManager so the
 * tens of searches only happen once per order.
 */

export const DEFAULT_ORDER_URLS: { url: string; title: string }[] = [
  {
    url: "https://comicbookreadingorders.com/other/star-wars-marvel-reading-order/",
    title: "Star Wars (Marvel)",
  },
];

/** Publisher groups (the first path segment of a CBO order URL) in display order. */
const ORDER_GROUPS: Record<string, string> = { marvel: "Marvel", dc: "DC", other: "Other" };

/** The publisher group a reading-order URL belongs to. */
export function readingOrderGroupFor(url: string): string {
  const segment = url.replace(/^https?:\/\/[^/]+\/?/, "").split(/[/?#]/)[0]?.toLowerCase() ?? "";
  return segment in ORDER_GROUPS ? segment : "other";
}

export function readingOrderGroupName(group: string): string {
  return ORDER_GROUPS[group] ?? group;
}

/** Groups in display order, each with its number of orders. */
export function readingOrderGroups(orders: { url: string }[]): { group: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const order of orders) {
    const group = readingOrderGroupFor(order.url);
    counts.set(group, (counts.get(group) ?? 0) + 1);
  }
  return Object.keys(ORDER_GROUPS)
    .filter((group) => counts.has(group))
    .map((group) => ({ group, count: counts.get(group) ?? 0 }));
}

const SEARCH_PAUSE_MS = 300;

export interface ReadingOrderConfig {
  id: string;
  url: string;
  title: string;
}

export interface ReadingOrderEntry {
  slug: string;
  /** Raw issue title, e.g. "The High Republic: The Blade #1". */
  title: string;
  /** Series name without the issue number. */
  series: string;
  issue?: number;
  year?: number;
}

interface MatchCache {
  /** series key -> matched BC mangaId (empty string when no match). */
  matches: Record<string, string>;
  /** BC titles for matched ids, used to build collection entries. */
  titles: Record<string, string>;
  /** Cover URLs captured from the search results. */
  covers: Record<string, string>;
  matchedAt: number;
  /** How many series groups have been searched (import resumes from here). */
  searchedUpTo?: number;
  /** Matcher that produced the matches; a bump re-searches stale entries. */
  matcherVersion?: number;
}

/** Bumped whenever matchSeriesOnBC changes what it would pick, so caches
 *  written by an older matcher are re-searched instead of served. */
const MATCHER_VERSION = 2;
const EXACT_TITLE_BONUS = 1;
const YEAR_IN_RANGE_BONUS = 0.35;
const YEAR_OUT_OF_RANGE_PENALTY = 0.25;
const MIN_MATCH_SCORE = 0.5;

/** Searches allowed per getOrderedSeries call; the import resumes on the
 *  next refresh so no single app call runs for minutes. */
const SEARCH_BUDGET_PER_CALL = 30;

const CACHE_STATE_PREFIX = "cbo_match_";
const DELETIONS_STATE_PREFIX = "cbo_del_";
const ADDITIONS_STATE_PREFIX = "cbo_add_";
const URLS_STATE_KEY = "cbo_order_urls";

export function getReadingOrderUrls(): string[] {
  const stored = Application.getState(URLS_STATE_KEY);
  const urls = typeof stored === "string" && stored.trim()
    ? stored.split(/[\n,]+/).map((u) => u.trim()).filter((u) => u.startsWith("http"))
    : [];
  return urls.length > 0 ? urls : DEFAULT_ORDER_URLS.map((d) => d.url);
}

function defaultTitleFor(url: string): string | undefined {
  return DEFAULT_ORDER_URLS.find((d) => d.url === url)?.title;
}

export function setReadingOrderUrls(urls: string): void {
  Application.setState(urls, URLS_STATE_KEY);
}

export function clearMatchCache(): void {
  for (const url of getReadingOrderUrls()) {
    Application.setState(undefined, CACHE_STATE_PREFIX + collectionIdFor(url));
  }
}

export function collectionIdFor(url: string): string {
  // Stable id from the URL path (unique enough per CBO page).
  const slug = url.replace(/^https?:\/\/[^/]+\//, "").replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "");
  return `cbo-${slug}`;
}

/**
 * Instant, network-free: the app aggregates this over every source and a
 * slow call here gets the whole source dropped from the collections list.
 * The real title fills in when the order is first opened.
 */
export async function getReadingOrderConfigs(): Promise<ReadingOrderConfig[]> {
  const configs: ReadingOrderConfig[] = [];
  for (const url of getReadingOrderUrls()) {
    const id = collectionIdFor(url);
    const cachedTitle = Application.getState(`cbo_title_${id}`) as string | undefined;
    configs.push({
      id,
      url,
      title: typeof cachedTitle === "string" && cachedTitle
        ? cachedTitle
        : defaultTitleFor(url) ?? "Reading order (import starts on first open)",
    });
  }
  return configs;
}

/** Parse a comicbookreadingorders.com page into ordered series groups. */
export interface ReadingOrderIssue {
  /** Stable per-issue slug from the CBO checklist. */
  slug: string;
  /** "The High Republic: The Blade #1" */
  title: string;
  series: string;
  issue?: number;
  year?: number;
  /** Era note, e.g. "382 BBY". */
  note?: string;
}

export function parseReadingOrder(html: string): {
  title: string;
  issues: ReadingOrderIssue[];
  seriesGroups: { series: string; year?: number; slugs: string[] }[];
} {
  const $ = cheerio.load(html);

  const pageTitle = ($('meta[property="og:title"]').attr("content") ||
    $("title").text()).replace(/\s*\|\s*Comic Book Reading Orders\s*$/i, "").trim();

  const issues: ReadingOrderIssue[] = [];
  const seriesGroups: { series: string; year?: number; slugs: string[] }[] = [];
  const seriesIndex = new Map<string, number>();

  $("ol.issues li.issue").each((_, element) => {
    const row = $(element);
    const slug = row.find("input[data-id]").attr("data-id") ?? "";
    const rawTitle = row.find(".issue-title").first().clone().children().remove().end().text().trim();
    if (!rawTitle) return;

    const yearText = row.find(".year").first().text().replace(/[^0-9]/g, "");
    const year = yearText ? parseInt(yearText, 10) : undefined;

    const noteRaw = row.find(".note").first().text().trim();
    const note = noteRaw.replace(/^-\s*/, "").trim() || undefined;

    // "Series Name #12" -> series + issue; entries without # are one-shots.
    const match = /^(.*?)\s*#(\d+(?:\.\d+)?)$/.exec(rawTitle);
    const series = (match ? match[1] : rawTitle).replace(/\s+/g, " ").trim();
    const issue = match ? parseFloat(match[2]) : undefined;
    if (!series) return;

    issues.push({ slug, title: rawTitle, series, issue, year, note });

    const key = seriesKey(series, year);
    const existing = seriesIndex.get(key);
    if (existing !== undefined) {
      if (slug) seriesGroups[existing].slugs.push(slug);
    } else {
      seriesIndex.set(key, seriesGroups.length);
      seriesGroups.push({ series, year, slugs: slug ? [slug] : [] });
    }
  });

  return { title: pageTitle, issues, seriesGroups };
}

function seriesKey(series: string, year?: number): string {
  return `${normalizeTitle(series)}|${year ?? ""}`;
}

export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/\(.*?\)/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Drops "Vol. 2"-style run markers: BC titles distinguish runs by year
 *  ("Star Wars (2015-)"), never by volume, and the site's search AND-matches
 *  every word, so the marker only finds titles that literally contain it. */
export function stripVolumeMarker(title: string): string {
  return title
    .replace(/\bvol(?:ume)?\.?\s*\d+\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** A search results page from BC. Anything but a results page (a rate
 *  limit or interstitial) throws, so it is never mistaken for "no match". */
async function fetchSearchPage(query: string): Promise<CheerioAPI> {
  const [response, data] = await Application.scheduleRequest({
    url: `https://batcave.biz/search/${encodeURIComponent(query)}`,
    method: "GET",
  });
  if (response.status !== 200) {
    throw new Error(`BC search failed (${response.status}) - try again in a moment.`);
  }
  const $ = cheerio.load(Application.arrayBufferToUTF8String(data));
  // Every results page states its hit count, even at zero.
  if (!$("body").text().replace(/\s+/g, " ").includes("Your query found")) {
    throw new Error("BC search was rate limited - try again in a moment.");
  }
  return $;
}

interface ScoredMatch {
  mangaId: string;
  title: string;
  cover: string;
  score: number;
}

/** Search BC for a series and pick the best-matching result. */
async function matchSeriesOnBC(series: string, year: number | undefined): Promise<ScoredMatch | undefined> {
  const name = stripVolumeMarker(normalizeTitle(series));
  if (!name) return undefined;

  // The site's search AND-matches every word and its titles distinguish
  // runs by year rather than volume, so ask in the site's own format
  // ("Star Wars 2015") and fall back to the bare name when BC's year range
  // does not line up with the reading order's.
  const queries = year !== undefined ? [`${name} ${year}`, name] : [name];
  const perfectScore = 1 + EXACT_TITLE_BONUS + (year !== undefined ? YEAR_IN_RANGE_BONUS : 0);
  let best: ScoredMatch | undefined;
  for (const query of queries) {
    if (best) await Application.sleep(SEARCH_PAUSE_MS / 1000);
    const $ = await fetchSearchPage(query);
    const match = pickBestMatch($, name, year);
    if (match && (!best || match.score > best.score)) best = match;
    if (best && best.score >= perfectScore) break;
  }
  return best;
}

function pickBestMatch($: CheerioAPI, name: string, year: number | undefined): ScoredMatch | undefined {
  let best: ScoredMatch | undefined;
  const nameTokens = new Set(name.split(" "));

  $(".readed").each((_, element) => {
    const unit = $(element);
    const link = unit.find(".readed__title a");
    const mangaIdRaw = link.attr("href");
    const title = link.text().trim();
    if (!mangaIdRaw || !title) return;

    const candidate = normalizeTitle(title);
    const candidateTokens = new Set(candidate.split(" "));
    let overlap = 0;
    for (const token of nameTokens) {
      if (token && candidateTokens.has(token)) overlap += 1;
    }
    // Balance how much of the name the title covers against how much other
    // text it carries: "Star Wars (2015-)" beats "Star Wars: Darth Vader
    // (2020-2024)", and a title that merely contains the words among many
    // others ("The Amory Wars: Good Apollo, ... Vol. 2") is not a match.
    const recall = nameTokens.size > 0 ? overlap / nameTokens.size : 0;
    const precision = candidateTokens.size > 0 ? overlap / candidateTokens.size : 0;
    let score = recall + precision > 0 ? (2 * recall * precision) / (recall + precision) : 0;
    if (candidate === name) score += EXACT_TITLE_BONUS;
    // The title must be plausible on its own; the year only discriminates
    // between plausible titles and cannot rescue an unrelated one.
    if (score < MIN_MATCH_SCORE) return;

    // Prefer candidates whose year range covers the reading order's year.
    if (year !== undefined) {
      const years = Array.from(title.matchAll(/(19|20)\d{2}/g)).map((m) => parseInt(m[0], 10));
      if (years.length > 0) {
        const minYear = Math.min(...years);
        const maxYear = Math.max(...years);
        score += year >= minYear - 1 && year <= maxYear + 1 ? YEAR_IN_RANGE_BONUS : -YEAR_OUT_OF_RANGE_PENALTY;
      }
    }

    const mangaId = parseMangaIdFromHref(mangaIdRaw);
    if (mangaId && (!best || score > best.score)) {
      const img = unit.find(".readed__img img");
      best = { mangaId, title, cover: absoluteCover(img.attr("data-src") || img.attr("src")), score };
    }
  });

  return best;
}

function absoluteCover(raw: string | undefined): string {
  const url = (raw ?? "").trim();
  if (!url) return "";
  if (url.startsWith("http")) return url;
  if (url.startsWith("//")) return `https:${url}`;
  return `https://batcave.biz/${url.replace(/^\/+/, "")}`;
}

function parseMangaIdFromHref(href: string): string | undefined {
  const match = /\/(\d+-[a-z0-9-]+)\.html/i.exec(href);
  return match ? match[1] : undefined;
}

/**
 * Load (building on first use) the ordered matched series for a reading
 * order. Searches run once and are cached in stateManager.
 */
/**
 * Loads the match cache and the ordered group list, parsing the CBO page on
 * first use. Throws only if the CBO page itself cannot be fetched.
 */
async function loadCacheAndGroups(config: ReadingOrderConfig): Promise<{
  cache: MatchCache;
  groups: { key: string; series: string; year?: number }[];
}> {
  const cacheKey = CACHE_STATE_PREFIX + config.id;
  let cache = Application.getState(cacheKey) as MatchCache | undefined;
  if (!cache || !cache.matches) {
    const [response, data] = await Application.scheduleRequest({
      url: config.url,
      method: "GET",
    });
    if (response.status !== 200) {
      throw new Error(`Reading order page failed (${response.status})`);
    }
    const parsed = parseReadingOrder(Application.arrayBufferToUTF8String(data));

    Application.setState(parsed.title, `cbo_title_${config.id}`);
    cache = {
      matches: {},
      covers: {},
      titles: {},
      matchedAt: Date.now(),
      searchedUpTo: 0,
      matcherVersion: MATCHER_VERSION,
    };

    const groups = parsed.seriesGroups.map((g) => ({
      key: seriesKey(g.series, g.year),
      series: g.series,
      year: g.year,
    }));
    Application.setState(groups, `cbo_groups_${config.id}`);
  }

  // Caches written by earlier releases lack newer fields; normalize them
  // before anything reads them.
  if (!cache.covers) cache.covers = {};
  if (!cache.titles) cache.titles = {};
  if (cache.searchedUpTo === undefined) cache.searchedUpTo = 0;
  // Matches made by an older matcher can be wrong (it searched the series
  // name verbatim, so "Star Wars Vol. 2" found "The Amory Wars ... Vol. 2");
  // re-search rather than keep serving them.
  if (cache.matcherVersion !== MATCHER_VERSION) {
    cache = { matches: {}, titles: {}, covers: {}, matchedAt: Date.now(), searchedUpTo: 0, matcherVersion: MATCHER_VERSION };
  }

  const groups = (Application.getState(`cbo_groups_${config.id}`) as
    | { key: string; series: string; year?: number }[]
    | undefined) ?? [];

  return { cache, groups };
}

/**
 * Makes sure groups [0, upto) have been searched, spending at most
 * SEARCH_BUDGET_PER_CALL searches per call; the caller re-invokes (page
 * loads, collection refreshes) to continue.
 */
/** Searches one series group and records the match ("" when BC has none).
 *  A failed search throws before anything is recorded, so the group is
 *  retried later instead of being filed as "not found". */
async function searchGroup(
  cache: MatchCache,
  config: ReadingOrderConfig,
  group: { key: string; series: string; year?: number },
): Promise<void> {
  const match = await matchSeriesOnBC(group.series, group.year);
  if (match) {
    cache.matches[group.key] = match.mangaId;
    cache.titles[group.key] = match.title;
    cache.covers[group.key] = match.cover;
  } else {
    cache.matches[group.key] = "";
  }
  // Persist every step: a killed call keeps its progress.
  Application.setState(cache, CACHE_STATE_PREFIX + config.id);
  await Application.sleep(SEARCH_PAUSE_MS / 1000);
}

/** Searches series groups in story order, at most SEARCH_BUDGET_PER_CALL per
 *  call, resuming from where the last call stopped. With `priorityKey`, only
 *  that group is searched: the entry the user opened must not wait behind the
 *  sequential import of every series before it. */
async function ensureSearched(
  config: ReadingOrderConfig,
  upto: number,
  priorityKey?: string,
): Promise<{ cache: MatchCache; groups: { key: string; series: string; year?: number }[]; complete: boolean }> {
  const { cache, groups } = await loadCacheAndGroups(config);
  const complete = () => groups.length > 0 && (cache.searchedUpTo ?? 0) >= groups.length;

  if (priorityKey !== undefined) {
    const group = groups.find((g) => g.key === priorityKey);
    if (group && cache.matches[group.key] === undefined) {
      await searchGroup(cache, config, group);
    }
    return { cache, groups, complete: complete() };
  }

  let searched = 0;
  const target = Math.min(upto, groups.length);
  for (let gi = cache.searchedUpTo ?? 0; gi < target && searched < SEARCH_BUDGET_PER_CALL; gi++) {
    const group = groups[gi];
    if (cache.matches[group.key] === undefined) {
      // A blocked search ends this pass; the cursor stays on the group so the
      // next call retries it, and nothing is recorded as a false "not found".
      try {
        await searchGroup(cache, config, group);
      } catch {
        break;
      }
      searched++;
    }
    cache.searchedUpTo = gi + 1;
    Application.setState(cache, CACHE_STATE_PREFIX + config.id);
  }

  return { cache, groups, complete: complete() };
}

/** Matched series for groups [from, to), deduped, in story order. */
function matchedSeriesInRange(
  cache: MatchCache,
  groups: { key: string; series: string; year?: number }[],
  from: number,
  to: number,
): SourceManga[] {
  const items: SourceManga[] = [];
  const seen = new Set<string>();
  for (let gi = Math.max(0, from); gi < Math.min(to, groups.length); gi++) {
    const group = groups[gi];
    const mangaId = cache.matches[group.key];
    if (!mangaId || seen.has(mangaId)) continue;
    seen.add(mangaId);
    items.push({
      mangaId,
      mangaInfo: {
        primaryTitle: cache.titles[group.key] ?? group.series,
        secondaryTitles: [],
        thumbnailUrl: cache.covers[group.key] || ORDER_FALLBACK_COVER,
        synopsis: "",
        contentRating: ContentRating.EVERYONE,
      } as SourceManga["mangaInfo"],
    });
  }
  return items;
}

/**
 * The ordered issue list for a reading order, cached in state (the CBO page
 * is re-fetched only when the cache is older than the TTL).
 */
export async function getReadingOrderIssues(
  config: ReadingOrderConfig,
): Promise<ReadingOrderIssue[]> {
  const listKey = `cbo_issues_${config.id}`;
  const timeKey = `cbo_issues_time_${config.id}`;
  const cached = Application.getState(listKey) as ReadingOrderIssue[] | undefined;
  const cachedAt = Application.getState(timeKey) as number | undefined;
  if (cached && cached.length > 0 && cachedAt && Date.now() - cachedAt < 6 * 60 * 60 * 1000) {
    return cached;
  }

  const [response, data] = await Application.scheduleRequest({
    url: config.url,
    method: "GET",
  });
  if (response.status !== 200) {
    throw new Error(`Reading order page failed (${response.status})`);
  }
  const parsed = parseReadingOrder(Application.arrayBufferToUTF8String(data));
  if (parsed.issues.length > 0) {
    Application.setState(parsed.issues, listKey);
    Application.setState(Date.now(), timeKey);
    Application.setState(parsed.title, `cbo_title_${config.id}`);
  }
  return parsed.issues.length > 0 ? parsed.issues : (cached ?? []);
}

/** All matched series so far (managed collections). Import resumes per call. */
export async function getOrderedSeries(
  config: ReadingOrderConfig,
  fetchCheerio?: (request: { url: string; method: string }) => Promise<CheerioAPI>,
): Promise<SourceManga[]> {
  void fetchCheerio;
  const { cache, groups, complete } = await ensureSearched(config, Number.MAX_SAFE_INTEGER);
  void complete;
  return matchedSeriesInRange(cache, groups, 0, cache.searchedUpTo ?? 0);
}

export function commitReadingOrderChanges(
  collectionId: string,
  additions: SourceManga[],
  deletions: SourceManga[],
): void {
  if (deletions.length > 0) {
    const key = DELETIONS_STATE_PREFIX + collectionId;
    const existing = (Application.getState(key) as string[] | undefined) ?? [];
    Application.setState([...existing, ...deletions.map((m) => m.mangaId)], key);
  }
  if (additions.length > 0) {
    const key = ADDITIONS_STATE_PREFIX + collectionId;
    const existing = (Application.getState(key) as SourceManga[] | undefined) ?? [];
    Application.setState([...existing, ...additions], key);
  }
}

export function getImportProgress(config: ReadingOrderConfig): {
  searched: number;
  total: number;
  complete: boolean;
} {
  const groups = Application.getState(`cbo_groups_${config.id}`) as
    | { key: string; series: string }[]
    | undefined;
  const cache = Application.getState(CACHE_STATE_PREFIX + config.id) as
    | { searchedUpTo?: number }
    | undefined;
  const total = groups?.length ?? 0;
  const searched = cache?.searchedUpTo ?? 0;
  return { searched, total, complete: total > 0 && searched >= total };
}

/** id -> { url, title } registry so virtual ids can resolve their CBO page. */
export function registerOrder(id: string, url: string, title: string): void {
  const reg = (Application.getState("cbo_registry") as Record<string, { url: string; title: string }> | undefined) ?? {};
  if (!reg[id] || reg[id].url !== url || reg[id].title !== title) {
    reg[id] = { url, title };
    Application.setState(reg, "cbo_registry");
  }
}

export function getOrderFromRegistry(id: string): { url: string; title: string } | undefined {
  const reg = (Application.getState("cbo_registry") as Record<string, { url: string; title: string }> | undefined) ?? {};
  return reg[id];
}

/** Cover of a reading order before any of its series has been matched: CBO's
 *  own share card (the og:image of every CBO page). The app rejects a
 *  SourceManga whose thumbnailUrl is not a URL, so "" is never an option. */
export const ORDER_FALLBACK_COVER = "https://comicbookreadingorders.com/assets/images/share.png";

/** Cover of the earliest matched series; the fallback cover until then. */
export function getFirstMatchedCover(config: ReadingOrderConfig): string {
  const cache = Application.getState(CACHE_STATE_PREFIX + config.id) as MatchCache | undefined;
  const groups = Application.getState(`cbo_groups_${config.id}`) as { key: string }[] | undefined;
  for (const g of groups ?? []) {
    const cover = cache?.covers?.[g.key];
    if (cover) return cover;
  }
  return ORDER_FALLBACK_COVER;
}

/** The matched BC manga id for a series key ("" when unmatched). */
export function getMatchedMangaId(config: ReadingOrderConfig, key: string): string {
  const cache = Application.getState(CACHE_STATE_PREFIX + config.id) as MatchCache | undefined;
  return cache?.matches?.[key] ?? "";
}

/**
 * Resolves one reading-order issue to its real batcave series + chapter id.
 * Advances the import up to this issue first (budget-bounded); throws a
 * descriptive error when the series was not matched or the import has not
 * reached this entry yet.
 */
export async function resolveReadingOrderIssue(
  config: ReadingOrderConfig,
  entry: ReadingOrderIssue,
  getSeriesChapters: (mangaId: string) => Promise<{ chapterId: string; chapNum: number; title?: string }[]>,
): Promise<{ realMangaId: string; realChapterId: string }> {
  const key = `${normalizeTitle(entry.series)}|${entry.year ?? ""}`;
  const { cache } = await ensureSearched(config, 0, key);
  const realMangaId = cache.matches[key];
  if (!realMangaId) {
    throw new Error(`"${entry.series}" was not found on BC for this reading order.`);
  }

  const chapters = await getSeriesChapters(realMangaId);
  let real = chapters.find((c) => entry.issue !== undefined && Math.abs(c.chapNum - entry.issue) < 0.001);
  if (!real) {
    real = chapters.find((c) => (c.title ?? "").includes(entry.issue !== undefined ? String(entry.issue) : entry.slug));
  }
  if (!real) {
    throw new Error(`Issue #${entry.issue ?? "?"} of "${entry.series}" was not found on BC.`);
  }
  return { realMangaId, realChapterId: real.chapterId };
}
