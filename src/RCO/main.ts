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

export class RCOExtension
  implements RCOImplementation
{
  requestManager = new ReadComicsOnlineInterceptor("main");
  cookieStorageInterceptor = new CookieStorageInterceptor({
    storage: "stateManager",
  });

  async initialise(): Promise<void> {
    this.requestManager.registerInterceptor();
    this.cookieStorageInterceptor.registerInterceptor();
    await this.syncWebViewUserAgent();
  }

  /**
   * cf_clearance cookies issued by the Cloudflare bypass are bound to the
   * exact user agent of the web view that solved the challenge. Images are
   * served from the same challenged domain, so every request must use that
   * user agent or Cloudflare rejects them and nothing loads.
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
   * The site's advanced search is a `#filterForm` whose values are POSTed to
   * /advSearchFilter as `params` (a jQuery-serialized form string) together
   * with the page number and the CSRF token embedded in the page's inline
   * script. The response is an HTML fragment of comic cards.
   */
  private async getFilteredSearchResults(
    title: string,
    searchMeta: NonNullable<Metadata["searchMeta"]>,
    page: number,
  ): Promise<PagedResults<SearchResultItem>> {
    const { body: searchPage } = await this.fetchDocument(
      `${baseUrl}/advanced-search`,
    );
    const tokenMatch = /'_token':\s*'([^']+)'/.exec(searchPage);
    if (!tokenMatch) {
      throw new Error("Could not find CSRF token for filtered search");
    }

    const formParts: string[] = [];
    if (searchMeta.categories) {
      formParts.push(`categories%5B%5D=${encodeURIComponent(searchMeta.categories)}`);
    }
    if (searchMeta.status) {
      formParts.push(`status%5B%5D=${encodeURIComponent(searchMeta.status)}`);
    }
    if (searchMeta.types) {
      formParts.push(`types%5B%5D=${encodeURIComponent(searchMeta.types)}`);
    }
    formParts.push("release=");
    formParts.push(`author=${encodeURIComponent(title)}`);

    const body = [
      `params=${formParts.join("&")}`,
      `page=${page}`,
      `_token=${encodeURIComponent(tokenMatch[1])}`,
    ].join("&");

    const [response, resultsHtml] = await Application.scheduleRequest({
      url: `${baseUrl}/advSearchFilter`,
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    this.checkCloudflare(
      response.status,
      Application.arrayBufferToUTF8String(resultsHtml),
    );

    const $ = cheerio.load(Application.arrayBufferToUTF8String(resultsHtml));
    const items = parseComicCards($);

    const hasNextPage = $(".pagination a[href*='page=']").toArray().some((el) => {
      const match = /page=(\d+)/.exec($(el).attr("href") ?? "");
      return match ? parseInt(match[1]) > page : false;
    });

    await this.ensureImageAccess(items[0]?.imageUrl ?? "");
    return {
      items,
      metadata: hasNextPage ? { page: page + 1, searchMeta } : undefined,
    };
  }

  /**
   * The site's quick-search endpoint, /search?query=, returns
   * {"suggestions":[{"value": title, "data": slug}]}.
   */
  private async getQuickSearchResults(title: string): Promise<SearchResultItem[]> {
    try {
      const [response, data] = await Application.scheduleRequest({
        url: `${baseUrl}/search?query=${encodeURIComponent(title)}`,
        method: "GET",
      });
      this.checkCloudflare(
        response.status,
        Application.arrayBufferToUTF8String(data),
      );
      const body = Application.arrayBufferToUTF8String(data);
      if (response.status !== 200) return [];
      const parsed = JSON.parse(body) as {
        suggestions?: { value?: string; data?: string }[];
      };
      return (parsed.suggestions ?? [])
        .filter((s) => s.value && s.data)
        .map((s) => ({
          mangaId: s.data as string,
          title: decodeEntities(s.value as string),
          imageUrl: "",
        }));
    } catch (error) {
      if (error instanceof CloudflareError) throw error;
      return [];
    }
  }

  async getMangaDetails(mangaId: string): Promise<SourceManga> {
    const request = { url: `${baseUrl}/comic/${mangaId}`, method: "GET" };

    const $ = await this.fetchCheerio(request);

    const title = $("h2.listmanga-header").first().text().trim();
    const image = absoluteUrl($(".boxed img").first().attr("src"));
    const description = $(".manga.well p").first().text().trim();

    // The info table is a definition list: dt label followed by dd value.
    let author = "";
    let type = "";
    const categories: string[] = [];
    $("dl.dl-horizontal dt").each((_, element) => {
      const label = $(element).text().trim();
      const value = $(element).next("dd").text().trim();
      if (label === "Author") author = value;
      if (label === "Type") type = value;
      if (label === "Categories") {
        $(element).next("dd").find("a").each((__, catEl) => {
          const cat = $(catEl).text().trim();
          if (cat) categories.push(cat);
        });
      }
    });

    const statusText = $("span.label").first().text().toLowerCase();
    const status = statusText.includes("ongoing")
      ? "ONGOING"
      : statusText.includes("complete")
        ? "COMPLETED"
        : "UNKNOWN";

    const tags: TagSection[] = [];
    const typeTags: string[] = [];
    if (type) typeTags.push(type);
    if (typeTags.length > 0) {
      tags.push({
        id: "type",
        title: "Type",
        tags: typeTags.map((t) => ({
          id: t.toLowerCase().replace(/[^a-z0-9]/g, ""),
          title: t,
        })),
      });
    }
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

    await this.ensureImageAccess(image);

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
    const request = {
      url: `${baseUrl}/comic/${sourceManga.mangaId}`,
      method: "GET",
    };
    const $ = await this.fetchCheerio(request);
    const chapters: Chapter[] = [];

    $("ul.chapters li").each((_, element) => {
      const unit = $(element);
      const link = unit.find("h5.chapter-title-rtl a");
      const href = link.attr("href") ?? "";

      const chapterId = parseChapterId(href);
      if (!chapterId) return;

      // e.g. "Batman (2016-) #162" or "Batman (2016-) #Annual 2022"
      const fullTitle = decodeEntities(link.text().trim());
      const numberPart = /#(.+)$/.exec(fullTitle)?.[1]?.trim() ?? chapterId;
      const chapterTitle = `#${numberPart}`;

      // e.g. "31 May. 2022"
      const dateText = unit.find(".date-chapter-title-rtl").text().trim();
      const publishDate = parseChapterDate(dateText);

      let chapNum = 0;
      const regularMatch = numberPart.match(/(\d+(?:\.\d+)?)/);
      if (regularMatch) {
        chapNum = parseFloat(regularMatch[1]);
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
    const request = {
      url: `${baseUrl}/comic/${chapter.sourceManga.mangaId}/${chapter.chapterId}`,
      method: "GET",
    };

    const $ = await this.fetchCheerio(request);

    const pages: string[] = [];

    // All pages are rendered at once in #all, lazily loaded through data-src.
    $("#all img, .imagecnt img").each((_, element) => {
      const raw = $(element).attr("data-src") || $(element).attr("src") || "";
      const src = absoluteUrl(raw.trim());
      if (src && !src.startsWith("data:")) {
        pages.push(src);
      }
    });

    if (pages.length === 0) {
      throw new Error("Reader page contained no images");
    }

    await this.ensureImageAccess(pages[0]);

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

    // Hot updates carousel: li.schedule-item with avatar, title and chapter.
    $("#schedule li.schedule-item").each((_, element) => {
      const unit = $(element);
      const mangaId = parseComicId(unit.find(".schedule-name a").attr("href"));
      const title = unit.find(".schedule-name a").text().trim();
      const image = absoluteUrl(unit.find(".schedule-avatar img").attr("src"));
      const latestChapter = unit.find(".schedule-add").text().trim();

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

    await this.ensureImageAccess(firstItemImage(items));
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

    // "Most Viewed" sidebar panel with small cover thumbs and view counts.
    $(".panel-success .list-group-item").each((_, element) => {
      const unit = $(element);
      const link = unit.find(".media-left a");
      const mangaId = parseComicId(link.attr("href"));
      const title = unit.find(".media-heading a").text().trim();
      const image = absoluteUrl(unit.find(".media-left img").attr("src"));
      const views = unit.find(".media-body").text().match(/([\d.,]+)\s*$/)?.[1] ?? "";

      if (title && mangaId && !collectedIds.includes(mangaId)) {
        collectedIds.push(mangaId);
        items.push({
          mangaId,
          imageUrl: image,
          title,
          supertitle: views ? `Views: ${views}` : undefined,
          type: "featuredCarouselItem",
        });
      }
    });

    await this.ensureImageAccess(firstItemImage(items));
    return {
      items,
      metadata: undefined,
    };
  }

  async getLatestComicsSectionItems(
    _section: DiscoverSection,
    metadata: { page?: number; collectedIds?: string[] } | undefined,
  ): Promise<PagedResults<DiscoverSectionItem>> {
    const page = metadata?.page ?? 1;
    const collectedIds = metadata?.collectedIds ?? [];

    const $ = await this.fetchCheerio({
      url: page > 1 ? `${baseUrl}/latest-release?page=${page}` : `${baseUrl}/latest-release`,
      method: "GET",
    });
    const items: DiscoverSectionItem[] = [];

    // Latest updates list: rows without cover images.
    $(".manga-item").each((_, element) => {
      const unit = $(element);
      const mangaId = parseComicId(unit.find("h3.manga-heading a").attr("href"));
      const title = unit.find("h3.manga-heading a").text().trim();
      const latestChapter = unit.find(".manga-chapter a").text().trim();

      if (title && mangaId && !collectedIds.includes(mangaId)) {
        collectedIds.push(mangaId);
        items.push(
          createDiscoverSectionItem({
            id: mangaId,
            image: "",
            title,
            subtitle: latestChapter,
            type: "simpleCarouselItem",
          }),
        );
      }
    });

    const hasNextPage = $(".pagination a[href*='page=']").toArray().some((el) => {
      const match = /page=(\d+)/.exec($(el).attr("href") ?? "");
      return match ? parseInt(match[1]) > page : false;
    });

    return {
      items,
      metadata: hasNextPage ? { page: page + 1, collectedIds } : undefined,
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

  private async fetchDocument(url: string): Promise<{ status: number; body: string }> {
    const [response, data] = await Application.scheduleRequest({
      url,
      method: "GET",
    });
    const body = Application.arrayBufferToUTF8String(data);
    this.checkCloudflare(response.status, body);
    return { status: response.status, body };
  }

  private imageAccessVerified = false;

  /**
   * Cover and page images share the challenged main domain (the CDN keeps
   * working without cookies). Probe the first image so we can raise a
   * Cloudflare bypass against the image host instead of showing broken
   * images.
   */
  private async ensureImageAccess(probeUrl: string): Promise<void> {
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

/** Image URL of the first carousel item, if it carries one. */
function firstItemImage(items: DiscoverSectionItem[]): string {
  const first = items[0];
  return first && "imageUrl" in first ? first.imageUrl : "";
}

/** Slug of a comic link, ignoring any trailing chapter segment. */
function parseComicId(href: string | undefined): string {
  if (!href) return "";
  const path = stripOrigin(href);
  const match = path.match(/^\/?comic\/([^/?#]+)/);
  return match ? decodeURIComponent(match[1]) : "";
}

/** Chapter id is the last URL segment, e.g. "162" or "annual2022". */
function parseChapterId(href: string | undefined): string {
  if (!href) return "";
  const path = stripOrigin(href);
  const match = path.match(/^\/?comic\/[^/]+\/([^/?#]+)/);
  return match ? decodeURIComponent(match[1]) : "";
}

function stripOrigin(href: string): string {
  return href.replace(/^https?:\/\/[^/]+/i, "").trim();
}

function absoluteUrl(raw: string | undefined): string {
  const url = (raw ?? "").replace(/\\\//g, "/").trim();
  if (!url) return "";
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith("//")) return `https:${url}`;
  return `${baseUrl}/${url.replace(/^\/+/, "")}`;
}

/**
 * Dates like "31 May. 2022"; returns undefined instead of an invalid date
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
 * Reads comic cards from a results page. Uses the comic-list card layout
 * (a .media block with a linked cover) and falls back to any link to a
 * comic's main page that contains a cover image.
 */
export function parseComicCards($: CheerioAPI): SearchResultItem[] {
  const items: SearchResultItem[] = [];
  const seen = new Set<string>();

  let cards = $(".media:has(.media-left a[href*='/comic/'])");
  if (cards.length === 0) {
    cards = $("a[href*='/comic/']:has(img)");
  }

  cards.each((_, element) => {
    const unit = $(element).is("a") ? $(element) : $(element).find(".media-left a").first();
    const mangaId = parseComicId(unit.attr("href"));
    if (!mangaId || seen.has(mangaId)) return;

    const img = $(element).find("img").first();
    const imageUrl = absoluteUrl(img.attr("data-src") || img.attr("src"));
    const title = (
      $(element).find(".media-heading").first().text().trim() ||
      unit.attr("title")?.trim() ||
      img.attr("alt")?.trim() ||
      ""
    ).replace(/\s+/g, " ");
    if (!title) return;

    seen.add(mangaId);
    items.push({ mangaId, title, imageUrl });
  });

  return items;
}

function decodeEntities(text: string): string {
  return cheerio.load(`<p>${text}</p>`)("p").text();
}

export const RCO = new RCOExtension();
