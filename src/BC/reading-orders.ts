import * as cheerio from "cheerio";
import { CheerioAPI } from "cheerio";
import { ContentRating, type ManagedCollection, type SourceManga } from "@paperback/types";

/**
 * Reading-order import for BC, backed by comicbookreadingorders.com.
 *
 * A reading order page lists hundreds of issues in story order. Those are
 * grouped into series (in first-appearance order), each series is matched to
 * a comic on BC via search, and the matched series are exposed to Paperback
 * as a managed library collection. Results are cached in stateManager so the
 * tens of searches only happen once per order.
 */

const DEFAULT_ORDER_URLS = [
  "https://comicbookreadingorders.com/other/star-wars-marvel-reading-order/",
];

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
}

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
  return urls.length > 0 ? urls : DEFAULT_ORDER_URLS;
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
        : "Reading order (import starts on first open)",
    });
  }
  return configs;
}

/** Parse a comicbookreadingorders.com page into ordered series groups. */
export function parseReadingOrder(html: string): {
  title: string;
  seriesGroups: { series: string; year?: number; slugs: string[] }[];
} {
  const $ = cheerio.load(html);

  const pageTitle = ($('meta[property="og:title"]').attr("content") ||
    $("title").text()).replace(/\s*\|\s*Comic Book Reading Orders\s*$/i, "").trim();

  const seriesGroups: { series: string; year?: number; slugs: string[] }[] = [];
  const seriesIndex = new Map<string, number>();

  $("ol.issues li.issue").each((_, element) => {
    const row = $(element);
    const slug = row.find("input[data-id]").attr("data-id") ?? "";
    const rawTitle = row.find(".issue-title").first().clone().children().remove().end().text().trim();
    if (!rawTitle) return;

    const yearText = row.find(".year").first().text().replace(/[^0-9]/g, "");
    const year = yearText ? parseInt(yearText, 10) : undefined;

    // "Series Name #12" -> series + issue; entries without # are one-shots.
    const match = /^(.*?)\s*#(\d+(?:\.\d+)?)$/.exec(rawTitle);
    const series = (match ? match[1] : rawTitle).replace(/\s+/g, " ").trim();
    const issue = match ? parseFloat(match[2]) : undefined;
    if (!series) return;

    const key = seriesKey(series, year);
    const existing = seriesIndex.get(key);
    if (existing !== undefined) {
      seriesGroups[existing].slugs.push(slug);
    } else {
      seriesIndex.set(key, seriesGroups.length);
      seriesGroups.push({ series, year, slugs: slug ? [slug] : [] });
    }
  });

  return { title: pageTitle, seriesGroups };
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

async function fetchPage(url: string): Promise<CheerioAPI> {
  const [response, data] = await Application.scheduleRequest({
    url,
    method: "GET",
  });
  if (response.status !== 200) {
    throw new Error(`Reading order request failed (${response.status})`);
  }
  return cheerio.load(Application.arrayBufferToUTF8String(data));
}

/** Search BC for a series and pick the best-matching result. */
async function matchSeriesOnBC(series: string, year: number | undefined): Promise<{ mangaId: string; title: string; cover: string } | undefined> {
  const normalized = normalizeTitle(series);
  if (!normalized) return undefined;

  // The site search handles some series names poorly ("vol 2" style markers
  // return no results), so fall back to progressively relaxed queries.
  const queries = [normalized];
  const stripped = normalized.replace(/\bvol(ume)?\s*\d+\b/g, " ").replace(/\s+/g, " ").trim();
  if (stripped && stripped !== normalized) queries.push(stripped);

  for (const query of queries) {
    let $: CheerioAPI;
    try {
      $ = await fetchPage(`https://batcave.biz/search/${encodeURIComponent(query)}`);
    } catch {
      continue;
    }
    const match = pickBestMatch($, query, year);
    if (match) return match;
  }
  return undefined;
}

function pickBestMatch($: CheerioAPI, query: string, year: number | undefined): { mangaId: string; title: string; cover: string } | undefined {
  let best: { mangaId: string; title: string; cover: string; score: number } | undefined;

  $(".readed").each((_, element) => {
    const unit = $(element);
    const link = unit.find(".readed__title a");
    const mangaIdRaw = link.attr("href");
    const title = link.text().trim();
    if (!mangaIdRaw || !title) return;

    const candidate = normalizeTitle(title);
    const queryTokens = new Set(query.split(" "));
    const candidateTokens = new Set(candidate.split(" "));
    let overlap = 0;
    for (const token of queryTokens) {
      if (token && candidateTokens.has(token)) overlap += 1;
    }
    let score = queryTokens.size > 0 ? overlap / queryTokens.size : 0;

    // Prefer candidates whose year range covers the reading order's year.
    if (year !== undefined) {
      const years = Array.from(title.matchAll(/(19|20)\d{2}/g)).map((m) => parseInt(m[0], 10));
      if (years.length > 0) {
        const minYear = Math.min(...years);
        const maxYear = Math.max(...years);
        score += year >= minYear - 1 && year <= maxYear + 1 ? 0.35 : -0.25;
      }
    }

    const mangaId = parseMangaIdFromHref(mangaIdRaw);
    const rowCover = absoluteCover(unit.find(".readed__img img").attr("data-src") || unit.find(".readed__img img").attr("src"));
    if (mangaId && (!best || score > best.score)) {
      best = { mangaId, title, cover: rowCover, score };
    }
  });

  if (best && best.score >= 0.5) {
    const matched = best;
    const coverRow = $(".readed").toArray()
      .map((el) => $(el))
      .find((unit) => parseMangaIdFromHref(unit.find(".readed__title a").attr("href") ?? "") === matched.mangaId);
    const cover = coverRow
      ? absoluteCover(coverRow.find(".readed__img img").attr("data-src") || coverRow.find(".readed__img img").attr("src"))
      : matched.cover;
    return { mangaId: matched.mangaId, title: matched.title, cover };
  }
  return undefined;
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
export async function getOrderedSeries(
  config: ReadingOrderConfig,
  fetchCheerio: (request: { url: string; method: string }) => Promise<CheerioAPI>,
): Promise<SourceManga[]> {
  const cacheKey = CACHE_STATE_PREFIX + config.id;
  const deletionsKey = DELETIONS_STATE_PREFIX + config.id;
  const additionsKey = ADDITIONS_STATE_PREFIX + config.id;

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
    cache = { matches: {}, covers: {}, titles: {}, matchedAt: Date.now() };

    const groups = parsed.seriesGroups.map((g) => ({
      key: seriesKey(g.series, g.year),
      series: g.series,
      year: g.year,
    }));
    Application.setState(groups, `cbo_groups_${config.id}`);

    // Resume where a previous call stopped, and only spend a bounded number
    // of searches per call so the app bridge never times out.
    // Caches written by earlier releases lack newer fields; normalize them
    // before anything reads them.
    if (!cache.covers) cache.covers = {};
    if (!cache.titles) cache.titles = {};
    if (cache.searchedUpTo === undefined) cache.searchedUpTo = 0;

    let searched = 0;
    for (let gi = cache.searchedUpTo ?? 0; gi < groups.length && searched < SEARCH_BUDGET_PER_CALL; gi++, searched++) {
      const group = groups[gi];
      const match = await matchSeriesOnBC(group.series, group.year);
      if (match) {
        cache.matches[group.key] = match.mangaId;
        cache.titles[group.key] = match.title;
        cache.covers[group.key] = match.cover;
      } else {
        cache.matches[group.key] = "";
      }
      cache.searchedUpTo = gi + 1;
      // Persist every step: a killed call keeps its progress.
      Application.setState(cache, cacheKey);
      await Application.sleep(SEARCH_PAUSE_MS / 1000);
    }
    Application.setState(cache, cacheKey);
  }

  const deletions = Application.getState(deletionsKey) as string[] | undefined;
  const additions = Application.getState(additionsKey) as SourceManga[] | undefined;
  const removed = new Set(deletions ?? []);

  const ordered: SourceManga[] = [];
  const seenIds = new Set<string>();
  for (const group of parseGroupsFromCache(config, cache)) {
    const mangaId = cache.matches[group.key];
    // Several reading-order groups can resolve to the same series; keep the
    // first (earliest story position) only.
    if (!mangaId || removed.has(mangaId) || seenIds.has(mangaId)) continue;
    seenIds.add(mangaId);
    ordered.push({
      mangaId,
      mangaInfo: {
        primaryTitle: cache.titles[group.key] ?? group.series,
        secondaryTitles: [],
        thumbnailUrl: cache.covers[group.key] ?? "",
        synopsis: "",
        contentRating: ContentRating.EVERYONE,
      } as SourceManga["mangaInfo"],
    });
  }

  for (const addition of additions ?? []) {
    if (!ordered.some((m) => m.mangaId === addition.mangaId)) {
      ordered.push(addition);
    }
  }
  return ordered;
}

interface CachedGroup {
  key: string;
  series: string;
  year?: number;
}

/** Replay the grouping of a cached match so order and series names survive. */
function parseGroupsFromCache(config: ReadingOrderConfig, cache: MatchCache): CachedGroup[] {
  const cachedGroups = Application.getState(`cbo_groups_${config.id}`) as CachedGroup[] | undefined;
  if (cachedGroups && cachedGroups.length > 0) {
    return cachedGroups.filter((g) => g.key in cache.matches);
  }
  return Object.keys(cache.matches).map((key) => ({
    key,
    series: key.split("|")[0],
  }));
}

/** Persist user edits made inside Paperback's collection UI. */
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

/** How far the import has progressed for a reading order. */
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
