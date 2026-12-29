import {
  AdvancedSearchForm,
  Chapter,
  ChapterDetails,
  ChapterProviding,
  Cookie,
  CookieStorageInterceptor,
  CloudflareBypassRequestProviding,
  CloudflareError,
  ContentRating,
  DiscoverSection,
  DiscoverSectionItem,
  DiscoverSectionProviding,
  DiscoverSectionType,
  Extension,
  MangaProviding,
  PagedResults,
  Request,
  SearchQuery,
  SearchResultItem,
  SearchResultsProviding,
  SourceManga,
  TagSection,
} from "@paperback/types";
import * as cheerio from "cheerio";
import { CheerioAPI } from "cheerio";
import { ReadComicsOnlineInterceptor } from "./interceptors";
import { Metadata } from "./model";
import { ReadComicsOnlineSearchForm } from "./forms";
import { decodeUrl } from "../utils/base64-url";

// Stored base64-encoded so the domains are not plain text in the bundle and
// can be rotated in one place if the site moves.
const ENCODED_BASE_URL = "aHR0cHM6Ly9yZWFkY29taWNzb25saW5lLnJ1";
const ENCODED_CDN_URL = "aHR0cHM6Ly9jZG4ucmVhZGNvbWljc29ubGluZS5ydQ==";

const baseUrl = decodeUrl(ENCODED_BASE_URL);
const cdnUrl = decodeUrl(ENCODED_CDN_URL);

type RCOImplementation = Extension &
  SearchResultsProviding &
  MangaProviding &
  ChapterProviding &
  CloudflareBypassRequestProviding &
  DiscoverSectionProviding;

export class RCOExtension implements RCOImplementation {
  requestManager = new ReadComicsOnlineInterceptor("main");
  cookieStorageInterceptor = new CookieStorageInterceptor({
    storage: "stateManager",
  });

  async initialise(): Promise<void> {
    this.requestManager.registerInterceptor();
    this.cookieStorageInterceptor.registerInterceptor();
    await this.syncWebViewUserAgent();
    // Drop any cached discover items from earlier releases so the app
    // actually re-requests sections from this version.
    Application.invalidateDiscoverSections();
  }

  /**
   * cf_clearance cookies issued by the Cloudflare bypass are bound to the
   * exact user agent of the web view that solved the challenge. Image hosts
   * gate on that user agent, so every request must use it or images come
   * back broken.
   */
  private async syncWebViewUserAgent(): Promise<void> {
    try {
      const { result } = await Application.executeInWebView({
        source: {
          html: "<!doctype html><html><head></head><body></body></html>",
          baseUrl: `${baseUrl}/`,
          loadCSS: false,
          loadImages: false,
        },
        inject: "return navigator.userAgent;",
        storage: { cookies: [] },
      });
      if (typeof result === "string" && result.trim()) {
        this.requestManager.setUserAgent(result.trim());
      }
    } catch {
    }
  }

  async getDiscoverSections(): Promise<DiscoverSection[]> {
    return [
      {
        id: "popular_section",
        title: "Popular",
        type: DiscoverSectionType.featured,
      },
      {
        id: "hot_comic_updates_section",
        title: "Hot Comic updates",
        type: DiscoverSectionType.simpleCarousel,
      },
      {
        id: "latest_comic_updates_section",
        title: "Latest Comic Updates",
        type: DiscoverSectionType.simpleCarousel,
      },
    ];
  }

  async getDiscoverSectionItems(
    section: DiscoverSection,
    metadata: Metadata | undefined,
  ): Promise<PagedResults<DiscoverSectionItem>> {
    switch (section.id) {
      case "popular_section":
        return this.getPopularSectionItems(section, metadata);
      case "hot_comic_updates_section":
        return this.getHotComicsSectionItems(section, metadata);
      case "latest_comic_updates_section":
        return this.getLatestComicsSectionItems(section, metadata);
      default:
        return { items: [] };
    }
  }

  async getAdvancedSearchForm(
    query: SearchQuery<Metadata>,
  ): Promise<AdvancedSearchForm> {
    return new ReadComicsOnlineSearchForm(query.metadata?.searchMeta);
  }

  async getSearchResults(
    query: SearchQuery<Metadata>,
    metadata: Metadata | undefined,
  ): Promise<PagedResults<SearchResultItem>> {
    const title = (query.title ?? "").trim();
    const searchMeta = query.metadata?.searchMeta ?? {
      status: "",
      types: "",
      categories: "",
    };
    const page = metadata?.page ?? 1;

    const hasFilters = Boolean(
      searchMeta.status || searchMeta.types || searchMeta.categories,
    );

    if (hasFilters) {
      const results = await this.getFilteredSearchResults(
        title,
        searchMeta,
        page,
      );
      // The filtered search came back empty for a text query on page one:
      // fall back to the site's quick-search endpoint.
      if (results.items.length === 0 && title && page === 1) {
        const quick = await this.getQuickSearchResults(title);
        if (quick.length > 0) {
          return { items: quick, metadata: undefined };
        }
      }
      return results;
    }

    if (title) {
      const quick = await this.getQuickSearchResults(title);
      return { items: quick, metadata: undefined };
    }

    return { items: [] };
  }

  /**
   * The advanced search is a plain GET form:
   * /advanced-search?name=..&status_id=..&type_id=..&category=..&page=N
   * Results are server-rendered comic cards, paginated with rel=next links.
   */
  private async getFilteredSearchResults(
    title: string,
    searchMeta: NonNullable<Metadata["searchMeta"]>,
    page: number,
  ): Promise<PagedResults<SearchResultItem>> {
    const params = new URLSearchParams({
      name: title,
      status_id: searchMeta.status,
      type_id: searchMeta.types,
      category: searchMeta.categories,
    });
    if (page > 1) {
      params.set("page", String(page));
    }

    const $ = await this.fetchCheerio({
      url: `${baseUrl}/advanced-search?${params.toString()}`,
      method: "GET",
    });

    const items = parseComicCards($);

    const hasNextPage = $("a[rel='next']").length > 0;
    await this.ensureCdnAccess(items[0]?.imageUrl ?? "");
    return {
      items,
      metadata: hasNextPage ? { page: page + 1, searchMeta } : undefined,
    };
  }

  /**
   * The site's quick-search endpoint, /search?query=, returns
   * {"suggestions":[{"value": title, "data": slug, "cover": imageUrl}]}.
   */
  private async getQuickSearchResults(title: string): Promise<SearchResultItem[]> {
    try {
      const [response, data] = await Application.scheduleRequest({
        url: `${baseUrl}/search?query=${encodeURIComponent(title)}`,
        method: "GET",
      });
      const body = Application.arrayBufferToUTF8String(data);
      this.checkCloudflare(response.status, body);
      if (response.status !== 200) return [];
      const parsed = JSON.parse(body) as {
        suggestions?: { value?: string; data?: string; cover?: string }[];
      };
      return (parsed.suggestions ?? [])
        .filter((s) => s.value && s.data)
        .map((s) => ({
          mangaId: s.data as string,
          title: decodeEntities(s.value as string),
          imageUrl: absoluteUrl(s.cover),
        }));
    } catch (error) {
      if (error instanceof CloudflareError) throw error;
      return [];
    }
  }

  async getMangaDetails(mangaId: string): Promise<SourceManga> {
    const comicUrl = `${baseUrl}/comic/${mangaId}`;
    this.requestManager.setReaderReferer(`${comicUrl}/`);
    const $ = await this.fetchCheerio({ url: comicUrl, method: "GET" });

    const title = $("h1").first().text().trim();
    const image = $(".grid > div:first-child img").first().attr("src") ?? "";
    const description = $(".bg-ink-900 p.text-sm.leading-relaxed").first().text().trim();
    const author = $('dl a[href*="/comic-list/author/"]').first().text().trim();

    const statusText = $("span.rounded-full").first().text().toLowerCase();
    const status = statusText.includes("ongoing")
      ? "ONGOING"
      : statusText.includes("complete")
        ? "COMPLETED"
        : "UNKNOWN";

    const tags: TagSection[] = [];

    const typeChips: string[] = [];
    $(".rc-chip").each((_, element) => {
      const text = $(element).text().trim();
      if (!text.includes("👁")) {
        typeChips.push(text);
      }
    });
    if (typeChips.length > 0) {
      tags.push({
        id: "type",
        title: "Type",
        tags: typeChips.map((t) => ({
          id: t.toLowerCase().replace(/[^a-z0-9]/g, ""),
          title: t,
        })),
      });
    }

    const categories: string[] = [];
    $('dl a[href*="/comic-list/category/"]').each((_, element) => {
      categories.push($(element).text().trim());
    });
    if (categories.length > 0) {
      tags.push({
        id: "categories",
        title: "Categories",
        tags: categories.map((c) => ({
          id: c.toLowerCase().replace(/[^a-z0-9]/g, ""),
          title: c,
        })),
      });
    }

    await this.ensureCdnAccess(image);

    return {
      mangaId,
      mangaInfo: {
        primaryTitle: title,
        secondaryTitles: [],
        thumbnailUrl: image,
        synopsis: description,
        author,
        rating: 0,
        contentRating: ContentRating.EVERYONE,
        status,
        tagGroups: tags,
      },
    };
  }

  async getChapters(sourceManga: SourceManga): Promise<Chapter[]> {
    const $ = await this.fetchCheerio({
      url: `${baseUrl}/comic/${sourceManga.mangaId}`,
      method: "GET",
    });
    const chapters: Chapter[] = [];

    // Find the Chapters section by its heading, then collect the chapter
    // rows: anchors carrying a text-brand-400 chapter label. The label text
    // always starts with "#" which excludes the "Read First" button.
    const chaptersSection = $("h2.rc-heading:contains('Chapters')").closest("section");
    chaptersSection.find("a:has(span.text-brand-400)").each((_, element) => {
      const link = $(element);
      const chapterLabel = link.find("span.text-brand-400").text().trim();
      if (!chapterLabel.startsWith("#")) return;
      const href = link.attr("href") ?? "";

      const chapterId = parseChapterId(href);
      if (!chapterId) return;

      // e.g. "#162" or "#Annual 2022"
      const chapterTitle = chapterLabel;

      // e.g. "31 May 2022"
      const dateText = link.find("span.text-xs").text().trim();
      const publishDate = parseChapterDate(dateText);

      let chapNum = 0;
      const regularMatch = chapterTitle.match(/#(\d+(?:\.\d+)?)/);
      if (regularMatch) {
        chapNum = parseFloat(regularMatch[1]);
      } else {
        const annualMatch = chapterTitle.match(/#(?:-\s*)?Annual\s+(\d+)/i);
        if (annualMatch) {
          chapNum = parseFloat(annualMatch[1]);
        }
      }

      chapters.push({
        chapterId,
        title: chapterTitle,
        sourceManga,
        chapNum,
        publishDate,
        volume: 0,
        langCode: "🇬🇧",
      });
    });

    return chapters.sort((a, b) => {
      return (a.publishDate?.getTime() ?? 0) - (b.publishDate?.getTime() ?? 0);
    });
  }

  async getChapterDetails(chapter: Chapter): Promise<ChapterDetails> {
    this.requestManager.setReaderReferer(
      `${baseUrl}/comic/${chapter.sourceManga.mangaId}/${chapter.chapterId}/`,
    );
    const $ = await this.fetchCheerio({
      url: `${baseUrl}/comic/${chapter.sourceManga.mangaId}/${chapter.chapterId}`,
      method: "GET",
    });

    const pages: string[] = [];

    // All pages are rendered at once in #reader-all with plain src attributes
    // pointing at the CDN host.
    $("#reader-all img").each((_, element) => {
      const src = $(element).attr("src");
      if (src) {
        pages.push(absoluteUrl(src.trim()));
      }
    });

    if (pages.length === 0) {
      throw new Error("Reader page contained no images");
    }

    await this.ensureCdnAccess(pages[0]);

    return {
      id: chapter.chapterId,
      mangaId: chapter.sourceManga.mangaId,
      pages,
    };
  }

  async getHotComicsSectionItems(
    _section: DiscoverSection,
    metadata: { page?: number; collectedIds?: string[] } | undefined,
  ): Promise<PagedResults<DiscoverSectionItem>> {
    const collectedIds = metadata?.collectedIds ?? [];

    const $ = await this.fetchCheerio({ url: baseUrl, method: "GET" });
    const items: DiscoverSectionItem[] = [];

    // Hot carousel: each a.hot-item is the anchor itself; image and chapter
    // number sit inside it as direct children.
    $("#hot-track a.hot-item").each((_, element) => {
      const unit = $(element);
      const mangaId = parseComicId(unit.attr("href"));
      const title = unit.find("p.truncate").text().trim();
      const image = unit.find("img").attr("src") ?? "";
      const latestChapter = unit.find(".text-brand-300").text().trim();

      if (title && mangaId && !collectedIds.includes(mangaId)) {
        collectedIds.push(mangaId);
        items.push(
          createDiscoverSectionItem({
            id: mangaId,
            image,
            title,
            subtitle: latestChapter,
            type: "simpleCarouselItem",
          }),
        );
      }
    });

    await this.ensureCdnAccess(firstItemImage(items));
    return {
      items,
      metadata: undefined,
    };
  }

  async getPopularSectionItems(
    _section: DiscoverSection,
    metadata: { page?: number; collectedIds?: string[] } | undefined,
  ): Promise<PagedResults<DiscoverSectionItem>> {
    const collectedIds = metadata?.collectedIds ?? [];

    const $ = await this.fetchCheerio({ url: baseUrl, method: "GET" });
    const items: DiscoverSectionItem[] = [];

    // The chart sidebar is gone; the hot items carousel doubles as the
    // featured section.
    $("#hot-track a.hot-item").each((_, element) => {
      const unit = $(element);
      const mangaId = parseComicId(unit.attr("href"));
      const title = unit.find("p.truncate").text().trim();
      const image = unit.find("img").attr("src") ?? "";
      const latestChapter = unit.find(".text-brand-300").text().trim();

      if (title && mangaId && !collectedIds.includes(mangaId)) {
        collectedIds.push(mangaId);
        items.push({
          mangaId,
          imageUrl: image,
          title,
          supertitle: latestChapter || undefined,
          type: "featuredCarouselItem",
        });
      }
    });

    await this.ensureCdnAccess(firstItemImage(items));
    return {
      items,
      metadata: undefined,
    };
  }

  async getLatestComicsSectionItems(
    _section: DiscoverSection,
    metadata: { page?: number; collectedIds?: string[] } | undefined,
  ): Promise<PagedResults<DiscoverSectionItem>> {
    const collectedIds = metadata?.collectedIds ?? [];

    const $ = await this.fetchCheerio({ url: baseUrl, method: "GET" });
    const items: DiscoverSectionItem[] = [];

    $(".release-card").each((_, element) => {
      const unit = $(element);
      const coverLink = unit.find("a.shrink-0");
      const mangaId = parseComicId(coverLink.attr("href"));

      const title = unit.find("a.line-clamp-2").text().trim();
      const image = coverLink.find("img").attr("src") ?? "";
      // The read button shows the latest chapter number (e.g. "#42").
      const latestChapter = unit.find("a.inline-flex").first().text().trim();

      if (title && mangaId && !collectedIds.includes(mangaId)) {
        collectedIds.push(mangaId);
        items.push(
          createDiscoverSectionItem({
            id: mangaId,
            image,
            title,
            subtitle: latestChapter,
            type: "simpleCarouselItem",
          }),
        );
      }
    });

    const hasNextPage = $("a[rel='next']").length > 0;

    await this.ensureCdnAccess(firstItemImage(items));
    return {
      items,
      metadata: hasNextPage ? { page: (metadata?.page ?? 1) + 1, collectedIds } : undefined,
    };
  }

  getMangaShareUrl(mangaId: string): string {
    return `${baseUrl}/comic/${mangaId}`;
  }

  async saveCloudflareBypassCookies(cookies: Cookie[]): Promise<void> {
    this.persistCookies(cookies);
  }

  async cloudflareBypassCompleted(
    _request: globalThis.Request,
    cookies: Cookie[],
    _localStorage: Record<string, string>,
  ): Promise<void> {
    this.persistCookies(cookies);
  }

  private persistCookies(cookies: Cookie[]): void {
    for (const cookie of cookies) {
      if (cookie.expires && cookie.expires.getTime() <= Date.now()) {
        continue;
      }
      this.cookieStorageInterceptor.setCookie(cookie);
    }
  }

  async fetchCheerio(request: Request): Promise<CheerioAPI> {
    const [response, data] = await Application.scheduleRequest(request);
    const html = Application.arrayBufferToUTF8String(data);
    this.checkCloudflare(response.status, html);
    if (response.status === 404) {
      throw new Error("Content not found");
    }
    return cheerio.load(html);
  }

  private imageAccessVerified = false;

  /**
   * Cover and page images live on the CDN subdomain. Probe the first image
   * so a challenge there raises the bypass against the image host instead of
   * silently showing broken images.
   */
  private async ensureCdnAccess(probeUrl: string): Promise<void> {
    if (this.imageAccessVerified || !probeUrl) return;
    if (!probeUrl.startsWith(baseUrl) && !probeUrl.startsWith(cdnUrl)) return;

    let status = 0;
    let head = "";
    try {
      const [response, data] = await Application.scheduleRequest({
        url: probeUrl,
        method: "GET",
        headers: { range: "bytes=0-0" },
      });
      status = response.status;
      head = Application.arrayBufferToUTF8String(data).slice(0, 64);
    } catch {
      return;
    }

    const challenged =
      status === 403 ||
      status === 503 ||
      head.trimStart().startsWith("<");
    if (challenged) {
      throw new CloudflareError({
        url: probeUrl,
        method: "GET",
        headers: { referer: `${baseUrl}/`, origin: baseUrl },
      } as Request);
    }

    this.imageAccessVerified = true;
  }

  private checkCloudflare(status: number, html: string): void {
    if (
      status === 503 ||
      status === 403 ||
      html.includes("Just a moment") ||
      html.includes("challenges.cloudflare.com") ||
      (html.includes("window.performance") && html.includes("crypto.subtle"))
    ) {
      throw new CloudflareError({
        url: baseUrl,
        method: "GET",
        headers: { referer: baseUrl, origin: baseUrl },
      } as Request);
    }
  }
}

/** Image URL of the first carousel item, if it carries one. */
function firstItemImage(items: DiscoverSectionItem[]): string {
  const first = items[0];
  return first && "imageUrl" in first ? first.imageUrl : "";
}

function createDiscoverSectionItem(options: {
  id: string;
  image: string;
  title: string;
  subtitle?: string;
  type: "simpleCarouselItem";
}): DiscoverSectionItem {
  return {
    type: options.type,
    mangaId: options.id,
    imageUrl: options.image,
    title: options.title,
    subtitle: options.subtitle,
    metadata: undefined,
  };
}

/** Slug of a comic's main page link; chapter links (/comic/slug/42) are skipped by callers. */
function parseComicId(href: string | undefined): string {
  if (!href) return "";
  const path = href.replace(/^https?:\/\/[^/]+/i, "");
  const match = path.match(/\/comic\/([^/?#]+)\/?(?:[?#]|$)/);
  return match ? decodeURIComponent(match[1]) : "";
}

/** Chapter id is the last URL segment, e.g. "162" or "annual2022". */
function parseChapterId(href: string | undefined): string {
  if (!href) return "";
  const path = href.replace(/^https?:\/\/[^/]+/i, "");
  const match = path.match(/\/comic\/[^/]+\/([^/?#]+)/);
  return match ? decodeURIComponent(match[1]) : "";
}

function absoluteUrl(raw: string | undefined): string {
  const url = (raw ?? "").replace(/\\\//g, "/").trim();
  if (!url) return "";
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith("//")) return `https:${url}`;
  return `${baseUrl}/${url.replace(/^\/+/, "")}`;
}

/**
 * Dates like "31 May 2022"; returns undefined instead of an invalid date
 * when the text is not a real date.
 */
function parseChapterDate(dateText: string): Date | undefined {
  const match = /^(\d{1,2})\s+([A-Za-z]+)\.?\s+(\d{4})$/.exec(dateText.trim());
  if (!match) return undefined;

  const [, day, monthName, year] = match;
  const month = new Date(Date.parse(`${monthName} 1, 2000`)).getMonth() + 1;
  if (isNaN(month)) return undefined;

  return new Date(`${year}-${String(month).padStart(2, "0")}-${day.padStart(2, "0")}`);
}

/**
 * Reads comic cards from a results page. Uses the current card layout
 * (an anchor wrapping .rc-cover) and falls back to any link to a comic's main
 * page that contains a cover image.
 */
export function parseComicCards($: CheerioAPI): SearchResultItem[] {
  const items: SearchResultItem[] = [];
  const seen = new Set<string>();

  let cards = $("a:has(.rc-cover)");
  if (cards.length === 0) {
    cards = $("a[href*='/comic/']:has(img)");
  }

  cards.each((_, element) => {
    const unit = $(element);
    const mangaId = parseComicId(unit.attr("href"));
    if (!mangaId || seen.has(mangaId)) return;

    const img = unit.find(".rc-cover img, img").first();
    const imageUrl = img.attr("data-src") || img.attr("src") || "";
    const title = (
      unit.find("p").first().text().trim() ||
      unit.attr("title")?.trim() ||
      img.attr("alt")?.trim() ||
      ""
    ).replace(/\s+/g, " ");
    if (!title) return;

    seen.add(mangaId);
    items.push({ mangaId, title, imageUrl: absoluteUrl(imageUrl) });
  });

  return items;
}

function decodeEntities(text: string): string {
  return cheerio.load(`<p>${text}</p>`)("p").text();
}

export const RCO = new RCOExtension();
