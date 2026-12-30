import {
  AdvancedSearchForm,
  Chapter,
  ChapterDetails,
  ChapterProviding,
  Cookie,
  CloudflareBypassRequestProviding,
  ManagedCollection,
  ManagedCollectionChangeset,
  ManagedCollectionProviding,
  SettingsFormProviding,
  CookieStorageInterceptor,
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
  Form,
} from "@paperback/types";
import * as cheerio from "cheerio";
import { CheerioAPI } from "cheerio";
import { URLBuilder } from "../utils/url-builder/base";
import { CaveInterceptor } from "./interceptors";
import { BCSearchForm, BC_GENRES } from "./forms";
import { BCSettingsForm } from "./settings";
import {
  collectionIdFor,
  commitReadingOrderChanges,
  getImportProgress,
  getOrderedSeries,
  getReadingOrderConfigs,
  getReadingOrderIssues,
  getFirstMatchedCover,
  getMatchedMangaId,
  getOrderFromRegistry,
  registerOrder,
  resolveReadingOrderIssue,
  normalizeTitle,
  stripVolumeMarker,
  readingOrderGroupFor,
  readingOrderGroupName,
  readingOrderGroups,
  DEFAULT_ORDER_URLS,
  type ReadingOrderConfig,
  type ReadingOrderIssue,
  clearMatchCache,
  setReadingOrderUrls,
  getReadingOrderUrls,
} from "./reading-orders";
import { Metadata } from "./model";
import { decodeUrl } from "../utils/base64-url";
import { sha256FirstWord } from "../utils/sha256";

// Stored base64-encoded so the domain is not plain text in the bundle and
// can be rotated in one place if the site moves.
const ENCODED_BASE_URL = "aHR0cHM6Ly9iYXRjYXZlLmJpeg==";
const baseUrl = decodeUrl(ENCODED_BASE_URL);

/** Reject after `seconds` so slow hosts can never hang a section render. */
async function withTimeout<T>(promise: Promise<T>, seconds: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}: timed out after ${seconds}s`)), seconds * 1000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// The suffix changes whenever a section's item shape changes, so the app
// drops discover items it cached from an older bundle.
const DISCOVER_SECTION_SIGNATURE = [
  "popular_section",
  "popular_now_section",
  "catalogue_section",
  "new_comic_section",
  "genres",
  "folders",
  "reading_orders",
].join(",") + "|2";

const VIRTUAL_PREFIX = "cbo-";

function isVirtualReadingOrder(mangaId: string): boolean {
  return mangaId.startsWith(VIRTUAL_PREFIX);
}

function virtualOrderConfig(mangaId: string): ReadingOrderConfig & { displayName: string } {
  const reg = getOrderFromRegistry(mangaId);
  return {
    id: mangaId,
    url: reg?.url ?? "",
    title: mangaId,
    displayName: reg?.title ?? mangaId,
  };
}

type BCImplementation = Extension &
  ManagedCollectionProviding &
  SettingsFormProviding &
  SearchResultsProviding &
  MangaProviding &
  ChapterProviding &
  CloudflareBypassRequestProviding &
  DiscoverSectionProviding;

export class BCExtension implements BCImplementation {
  requestManager = new CaveInterceptor("main");
  cookieStorageInterceptor = new CookieStorageInterceptor({
    storage: "stateManager",
  });

  async initialise(): Promise<void> {
    this.requestManager.registerInterceptor();
    this.cookieStorageInterceptor.registerInterceptor();
    await this.syncWebViewUserAgent();
    // Drop cached discover items only when the section list itself changed;
    // invalidating every launch forces a full re-fetch for no reason.
    const signature = Application.getState("bc_discover_signature");
    if (signature !== DISCOVER_SECTION_SIGNATURE) {
      Application.invalidateDiscoverSections();
      Application.setState(DISCOVER_SECTION_SIGNATURE, "bc_discover_signature");
    }
    // Warm the section chip caches so Browse never sits on a cold spinner.
    void this.getReadingOrdersSectionItems({ id: "reading_orders" } as never);
    void this.getFoldersSectionItems({ id: "folders" } as never);
    void this.getPopularNowSectionItems({ id: "popular_now_section" } as never);
  }

  /**
   * cf_clearance cookies issued by the Cloudflare bypass are bound to the
   * exact user agent of the web view that solved the challenge. Schedule our
   * requests with that same user agent, or Cloudflare rejects everything and
   * images stop loading.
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
        id: "popular_now_section",
        title: "Popular Now",
        type: DiscoverSectionType.simpleCarousel,
      },
      {
        id: "catalogue_section",
        title: "Catalogue",
        type: DiscoverSectionType.simpleCarousel,
      },
      {
        id: "new_comic_section",
        title: "New Comics",
        type: DiscoverSectionType.simpleCarousel,
      },
      { id: "genres", title: "Genres", type: DiscoverSectionType.genres },
      { id: "folders", title: "Folders", type: DiscoverSectionType.genres },
      { id: "reading_orders", title: "Reading Orders", type: DiscoverSectionType.genres },
    ];
  }

  async getDiscoverSectionItems(
    section: DiscoverSection,
  ): Promise<PagedResults<DiscoverSectionItem>> {
    switch (section.id) {
      case "popular_section":
        return this.getPopularSectionItems(section);
      case "popular_now_section":
        return this.getPopularNowSectionItems(section);
      case "catalogue_section":
        return this.getCatalogueSectionItems(section);
      case "new_comic_section":
        return this.getNewComicsSectionItems(section);
      case "genres":
        return this.getGenreSectionItems(section);
      case "folders":
        return this.getFoldersSectionItems(section);
      case "reading_orders":
        return this.getReadingOrdersSectionItems(section);
      default:
        return { items: [] };
    }
  }

  async getAdvancedSearchForm(
    query: SearchQuery<Metadata>,
  ): Promise<AdvancedSearchForm> {
    return new BCSearchForm(query.metadata);
  }

  async getSearchResults(
    query: SearchQuery<Metadata>,
    metadata: Metadata | undefined,
  ): Promise<PagedResults<SearchResultItem>> {
    // query.metadata carries the chip/filter payload (genre, folder, event);
    // the `metadata` parameter is pagination state from the previous page.
    const page = metadata?.page ?? 1;

    // Compile pagination metadata with every key present (bridge rule).
    const nextPageMetadata = (): Metadata => ({
      page: page + 1,
      collectedIds: [],
      genre: query.metadata?.genre ?? "",
      folderUrl: query.metadata?.folderUrl ?? "",
      readingOrderGroup: query.metadata?.readingOrderGroup ?? "",
    });

    // Reading-order group chip: that publisher's orders from the cached CBO
    // catalog, each a virtual series whose chapters are the ordered issues.
    if (query.metadata?.readingOrderGroup) {
      const group = String(query.metadata.readingOrderGroup);
      const items: SearchResultItem[] = [];
      for (const order of await this.readingOrderCatalog()) {
        if (readingOrderGroupFor(order.url) !== group) continue;
        const mangaId = collectionIdFor(order.url);
        registerOrder(mangaId, order.url, order.title);
        items.push({
          mangaId,
          title: order.title,
          imageUrl: getFirstMatchedCover({ id: mangaId, url: order.url, title: order.title }),
          subtitle: "Reading order",
        });
      }
      return { items };
    }

    if (query.metadata?.folderUrl) {
      const url = new URLBuilder(query.metadata.folderUrl);
      if (page > 1) {
        url.addPath("page").addPath(page.toString());
      }
      const $ = await this.fetchCheerio({ url: url.build(), method: "GET" });
      const items = parseFolderPosters($);
      return {
        items,
        ...($("a.pagination__pages, .pagination__pages a").length > 0 || hasNextPage($)
          ? { metadata: nextPageMetadata() }
          : {}),
      };
    }

    if (query.metadata?.genre) {
      const url = new URLBuilder(baseUrl)
        .addPath("genres")
        .addPath(query.metadata.genre);
      if (page > 1) {
        url.addPath("page").addPath(page.toString());
      }
      const $ = await this.fetchCheerio({ url: url.build(), method: "GET" });
      return {
        items: this.parseReadedList($),
        ...(
          hasNextPage($)
            ? { metadata: nextPageMetadata() }
            : {}
        ),
      };
    }

    // Example URL: <base>/search/invincible
    // With PAGE: <base>/search/invincible/page/2/
    // DOES NOT WORK WITH NO TITLE: <base>/search/

    if (!query.title) {
      const catalogueResults = await this.getCatalogueSectionItems(
        {
          id: "catalogue_section",
          title: "",
          type: DiscoverSectionType.simpleCarousel,
        },
        metadata,
      );
      return {
        items: catalogueResults.items
          .map((item) => {
            if (item.type === "simpleCarouselItem") {
              const searchItem: SearchResultItem = {
                mangaId: item.mangaId,
                title: item.title,
                imageUrl: item.imageUrl,
                subtitle: item.subtitle,
                metadata: item.metadata,
              };
              return searchItem;
            }
            return null;
          })
          .filter((item): item is SearchResultItem => item !== null),
        metadata: catalogueResults.metadata,
      };
    }

    // BC titles distinguish runs by year, never by volume, and the site's
    // search AND-matches every word: "Star Wars vol 2" would only find the
    // few titles literally containing "Vol. 2" (e.g. "The Amory Wars ... Vol. 2").
    const searchTitle = stripVolumeMarker(query.title) || query.title;
    let $ = await this.fetchCheerio({ url: this.buildSearchUrl(searchTitle, page), method: "GET" });
    let searchResults = this.parseReadedList($);

    if (searchResults.length === 0) {
      const relaxed = relaxSearchTitle(searchTitle);
      if (relaxed && relaxed !== searchTitle) {
        $ = await this.fetchCheerio({ url: this.buildSearchUrl(relaxed, page), method: "GET" });
        searchResults = this.parseReadedList($);
      }
    }

    // The site ranks by popularity; series actually titled with the query
    // ("Star Wars (2015-)") belong ahead of "Star Wars: Darth Vader".
    const wanted = normalizeTitle(searchTitle);
    const off = (title: string) => (normalizeTitle(title) === wanted ? 0 : 1);
    searchResults.sort((a, b) => off(a.title) - off(b.title));

    return {
      items: searchResults,
      metadata: hasNextPage($) ? { page: page + 1 } : undefined,
    };
  }

  buildSearchUrl(title: string, page: number): string {
    const urlBuilder = new URLBuilder(baseUrl).addPath("search").addPath(title, true);

    if (page > 1) {
      urlBuilder.addPath("page").addPath(page.toString());
    }

    return urlBuilder.build();
  }

  parseReadedList($: CheerioAPI): SearchResultItem[] {
    const searchResults: SearchResultItem[] = [];

    $(".readed").each((_, element) => {
      const unit = $(element);
      const infoLink = unit.find(".readed__title a");
      const title = infoLink.text().trim();
      const imgEl = unit.find(".readed__img img");
      const image = absoluteUrl(imgEl.attr("data-src") || imgEl.attr("data-lazy-src") || imgEl.attr("src"));
      const mangaId = parseMangaId(infoLink.attr("href"));
      const latestChapterText = unit.find(".readed__info li:last-child").text().trim();
      const latestChapter = latestChapterText
        .replace("Last issue:", "")
        .trim()
        .replace(/.*#(\d+).*/, "#$1");

      if (!mangaId) return;

      searchResults.push({
        mangaId: mangaId,
        imageUrl: image,
        title: title,
        subtitle: latestChapter,
        metadata: undefined,
      });
    });

    return searchResults;
  }

  async getMangaDetails(mangaId: string): Promise<SourceManga> {
    if (isVirtualReadingOrder(mangaId)) {
      return this.getReadingOrderMangaDetails(mangaId);
    }

    // Expected mangaId: 6975-invincible-2003
    const request = { url: mangaUrl(mangaId), method: "GET" };

    const $ = await this.fetchCheerio(request);

    const title = $("h1").first().text().trim();
    const image = absoluteUrl($(".page__poster img").attr("src"));
    const description = $(".page__text").text().trim();

    const ratingMatch = /(\d+(\.\d+)?)/.exec($(".page__poster-rating-score").first().text());
    const rating = ratingMatch ? parseFloat(ratingMatch[1]) : 0;

    const statusText = $(".page__list li")
      .filter((_, el) => $(el).text().includes("Release type"))
      .first()
      .text()
      .toLowerCase();

    const status = statusText.includes("completed")
      ? "COMPLETED"
      : statusText.includes("ongoing")
        ? "ONGOING"
        : "UNKNOWN";

    const tags: TagSection[] = [];
    const genres: string[] = [];

    $(".page__tags a").each((_, element) => {
      genres.push($(element).text().trim());
    });

    if (genres.length > 0) {
      tags.push({
        id: "genres",
        title: "Genres",
        tags: genres.map((genre) => ({
          id: genre.toLowerCase().replace(/[^a-z0-9]/g, ""),
          title: genre,
        })),
      });
    }

    return {
      mangaId: mangaId,
      mangaInfo: {
        primaryTitle: title,
        secondaryTitles: [],
        thumbnailUrl: image,
        synopsis: description,
        rating: rating,
        contentRating: ContentRating.EVERYONE,
        status: status,
        tagGroups: tags,
      },
    };
  }

  private async getReadingOrderMangaDetails(mangaId: string): Promise<SourceManga> {
    const config = virtualOrderConfig(mangaId);
    const reg = getOrderFromRegistry(mangaId);
    const issues = await getReadingOrderIssues(config).catch(() => [] as ReadingOrderIssue[]);
    const cover = getFirstMatchedCover(config);

    return {
      mangaId,
      mangaInfo: {
        primaryTitle: reg?.title ?? config.displayName,
        secondaryTitles: [],
        thumbnailUrl: cover,
        synopsis: `Comic book reading order from comicbookreadingorders.com — ${issues.length || "hundreds of"} issues in story order. Open chapters in order; issues whose series are not on BC are listed but cannot be opened.`,
        author: "comicbookreadingorders.com",
        contentRating: ContentRating.EVERYONE,
        status: "COMPLETED",
        tagGroups: [
          {
            id: "reading-order",
            title: "Reading Order",
            tags: [{ id: "readingorder", title: "Reading Order" }],
          },
        ],
      },
    };
  }

  async getChapters(sourceManga: SourceManga): Promise<Chapter[]> {
    if (isVirtualReadingOrder(sourceManga.mangaId)) {
      const config = virtualOrderConfig(sourceManga.mangaId);
      const issues = await getReadingOrderIssues(config);
      return issues.map((issue, idx) => ({
        chapterId: issue.slug,
        title: `${String(idx + 1).padStart(3, "0")} · ${issue.title}${issue.note ? ` — ${issue.note}` : ""}`,
        sourceManga,
        chapNum: idx + 1,
        volume: 0,
        langCode: "🇬🇧",
      }));
    }

    // Expected mangaId format: 6975-invincible-2003
    const request = {
      url: mangaUrl(sourceManga.mangaId),
      method: "GET",
    };
    const $ = await this.fetchCheerio(request);
    const chapters: Chapter[] = [];

    const chapterScript =
      $(".page__chapters-list script")
        .filter((_, el) => {
          const content = $(el).html();
          return content ? content.includes("__DATA__") : false;
        })
        .first()
        .html() || "";

    const jsonMatch = chapterScript.match(/window\.__DATA__\s*=\s*({[\s\S]*?});/);
    const jsonData = jsonMatch ? jsonMatch[1] : null;

    interface ChapterData {
      id: number;
      title?: string;
      posi: number;
      date?: string;
    }

    interface ParsedData {
      chapters?: ChapterData[];
    }

    try {
      if (!jsonData) throw new Error("No JSON data found");

      const parsedData: ParsedData = JSON.parse(jsonData) as ParsedData;

      if (parsedData.chapters) {
        parsedData.chapters.forEach((chapter: ChapterData) => {
          if (chapter.id && typeof chapter.id === "number") {
            chapters.push({
              chapterId: chapter.id.toString(),
              title: chapter.title?.trim() || `Chapter ${chapter.posi}`,
              sourceManga,
              chapNum: chapter.posi,
              publishDate: parsePublishDate(chapter.date),
              volume: 0,
              langCode: "🇬🇧",
            });
          } else {
            console.error(`Invalid Chapter`);
          }
        });
      }
    } catch (err) {
      console.error("Error parsing JSON data:", err);
    }

    return chapters;
  }

  async getChapterDetails(chapter: Chapter): Promise<ChapterDetails> {
    if (isVirtualReadingOrder(chapter.sourceManga.mangaId)) {
      const config = virtualOrderConfig(chapter.sourceManga.mangaId);
      const issues = await getReadingOrderIssues(config);
      const idx = issues.findIndex((e) => e.slug === chapter.chapterId);
      if (idx === -1) throw new Error("Reading order entry not found");
      const entry = issues[idx];

      const minimalInfo = {
        primaryTitle: entry.series,
        secondaryTitles: [] as string[],
        thumbnailUrl: "",
        synopsis: "",
        contentRating: ContentRating.EVERYONE,
      };

      const { realMangaId, realChapterId } = await resolveReadingOrderIssue(
        config,
        entry,
        idx,
        async (realMangaId) => {
          const realChapters = await this.getChapters({
            mangaId: realMangaId,
            mangaInfo: minimalInfo,
          } as SourceManga);
          return realChapters.map((c) => ({ chapterId: c.chapterId, chapNum: c.chapNum, title: c.title }));
        },
      );

      return this.getChapterDetails({
        chapterId: realChapterId,
        sourceManga: { mangaId: realMangaId, mangaInfo: minimalInfo } as SourceManga,
        chapNum: entry.issue ?? 0,
      } as Chapter);
    }

    // news_id = numeric mangaId prefix, chapter_id = chapterId.
    const newsId = parseNewsId(chapter.sourceManga.mangaId);
    if (!newsId) {
      throw new Error(`Could not read a news id from mangaId "${chapter.sourceManga.mangaId}"`);
    }

    try {
      // The reader page at /reader/<news_id>/<chapter_id> carries the
      // window.__DATA__ payload with the page list and, for multi-page
      // chapters, the proof-of-work seed needed to unlock the images.
      const readerUrl = `${baseUrl}/reader/${newsId}/${chapter.chapterId}`;
      // Images of this chapter are served relative to the reader session:
      // subsequent image requests must carry the reader page as referer.
      this.requestManager.setReaderReferer(readerUrl);
      const request = {
        url: readerUrl,
        method: "GET",
        // Like navigating to the reader from the comic's page.
        referer: mangaUrl(chapter.sourceManga.mangaId),
      };

      const [response, data] = await Application.scheduleRequest(request);
      const html = Application.arrayBufferToUTF8String(data);
      this.checkCloudflare(response.status, html);

      const jsonData = /window\.__DATA__\s*=\s*({[\s\S]*?});/.exec(html)?.[1];
      if (!jsonData) {
        throw new Error("Reader page did not include chapter data");
      }
      const readerData = JSON.parse(jsonData) as BCReaderData;

      let images = (readerData.images ?? []).map(absoluteUrl);

      // Multi-page chapters hide their image list behind a SHA-256
      // proof-of-work: solve the seed from __DATA__ and exchange it for the
      // signed image URLs on the image host.
      if (readerData.rk && (readerData.pages ?? 0) > 1) {
        const hydrated = await this.hydrateChapter(readerData, newsId, chapter.chapterId);
        if (hydrated.length > 0) {
          images = hydrated.map(absoluteUrl);
        }
      }

      const pages = images.filter((page) => page);
      if (pages.length === 0) {
        throw new Error("No page images were returned for this chapter");
      }

      return {
        id: chapter.chapterId,
        mangaId: chapter.sourceManga.mangaId,
        pages,
      };
    } catch (error) {
      console.error("Error fetching chapter details:", error);
      throw error;
    }
  }

  /**
   * Solves the reader proof-of-work and exchanges the solution for the
   * signed image list, mirroring the site reader's hydrateChapter():
   * POST /engine/ajax/controller.php?mod=api&action=reader/getChapterData
   * with {news_id, chapter_id, rk, rn (salt), rs (nonce), rp, hydrate: 1}.
   */
  private async hydrateChapter(
    readerData: BCReaderData,
    newsId: string,
    chapterId: string,
  ): Promise<string[]> {
    const difficulty = Math.max(8, Math.min(14, parseInt(String(readerData.rv ?? ""), 10) || 11));
    const type = readerData.rp === "e" ? "e" : "r";
    const salt = randomHex(16);
    const nonce = solveProofOfWork(readerData.rk as string, salt, type, difficulty);

    const request = {
      url: `${baseUrl}/engine/ajax/controller.php?mod=api&action=reader/getChapterData`,
      method: "POST",
      headers: {
        "content-type": "application/json",
        // The site's reader runs this fetch from the reader page itself.
        referer: `${baseUrl}/reader/${newsId}/${chapterId}`,
      },
      body: JSON.stringify({
        news_id: newsId,
        chapter_id: chapterId,
        rk: readerData.rk,
        rn: salt,
        rs: String(nonce),
        rp: type,
        hydrate: 1,
      }),
    };

    const [response, data] = await Application.scheduleRequest(request);
    if (response.status === 503 || response.status === 403) {
      throw new CloudflareError({
        url: baseUrl,
        method: "GET",
        headers: { referer: baseUrl, origin: baseUrl },
      } as Request);
    }

    const parsed = JSON.parse(Application.arrayBufferToUTF8String(data)) as {
      success?: boolean;
      error?: string;
      data?: { images?: string[]; pages?: number };
    };

    if (parsed.success === false) {
      throw new Error(parsed.error ?? "Chapter data request was rejected");
    }

    return parsed.data?.images ?? [];
  }

  private checkCloudflare(status: number, html: string): void {
    if (
      status === 503 ||
      status === 403 ||
      isBotCheckPage(html)
    ) {
      throw new CloudflareError({
        url: baseUrl,
        method: "GET",
        headers: { referer: baseUrl, origin: baseUrl },
      } as Request);
    }
  }

  async getCatalogueSectionItems(
    _section: DiscoverSection,
    metadata?: Metadata,
  ): Promise<PagedResults<DiscoverSectionItem>> {
    const page = metadata?.page ?? 1;
    const collectedIds = metadata?.collectedIds ?? [];

    const urlBuilder = new URLBuilder(baseUrl).addPath("comix/");

    if (page > 1) {
      urlBuilder.addPath("page").addPath(page.toString());
    }

    const request = {
      url: urlBuilder.build(),
      method: "GET",
    };

    const $ = await this.fetchCheerio(request);
    const items: DiscoverSectionItem[] = [];

    $("#dle-content .readed").each((_, element) => {
      const unit = $(element);
      const infoLink = unit.find(".readed__title a");
      const title = infoLink.text().trim();
      const imgEl = unit.find(".readed__img img");
      const image = absoluteUrl(imgEl.attr("data-src") || imgEl.attr("data-lazy-src") || imgEl.attr("src"));
      const mangaId = parseMangaId(infoLink.attr("href"));
      const latestChapterText = unit.find(".readed__info li:last-child").text().trim();
      const latestChapter = latestChapterText.replace("Last issue:", "").trim();

      if (title && mangaId && !collectedIds.includes(mangaId)) {
        collectedIds.push(mangaId);
        items.push(
          createDiscoverSectionItem({
            id: mangaId,
            image: image,
            title: title,
            subtitle: latestChapter,
            type: "simpleCarouselItem",
          }),
        );
      }
    });

    return {
      items: items,
      metadata: hasNextPage($) ? { page: page + 1, collectedIds } : undefined,
    };
  }

  /**
   * Serve a cached list instantly; refresh in the background when stale.
   * A never-frozen spinner matters more than always-fresh data here.
   */
  private async cachedList<T>(
    cacheKey: string,
    ttlMs: number,
    fetchList: () => Promise<T[]>,
    fallback: T[] = [],
  ): Promise<T[]> {
    const persist = (items: T[]): void => {
      if (items.length > 0) {
        Application.setState({ items, fetchedAt: Date.now() }, cacheKey);
      }
    };
    const cached = Application.getState(cacheKey) as
      | { items: T[]; fetchedAt: number }
      | undefined;
    if (cached?.items?.length) {
      if (Date.now() - (cached.fetchedAt ?? 0) >= ttlMs) {
        void fetchList().then(persist).catch(() => {});
      }
      return cached.items;
    }
    // Nothing cached at all: first-ever load has to wait for one fetch.
    try {
      const items = await fetchList();
      persist(items);
      return items;
    } catch {
      return fallback;
    }
  }

  private async cachedSectionItems(
    cacheKey: string,
    ttlMs: number,
    fetchItems: () => Promise<DiscoverSectionItem[]>,
  ): Promise<PagedResults<DiscoverSectionItem>> {
    return { items: await this.cachedList(cacheKey, ttlMs, fetchItems) };
  }

  /**
   * Reading orders from comicbookreadingorders.com: one chip per publisher
   * group. A chip lists that group's orders, each a virtual series whose
   * chapters are the ordered issues.
   */
  async getReadingOrdersSectionItems(
    _section: DiscoverSection,
  ): Promise<PagedResults<DiscoverSectionItem>> {
    return { items: readingOrderChips(await this.readingOrderCatalog()) };
  }

  /** The CBO catalog, state-cached; falls back to the default order when the
   * site cannot be reached so the section always has something to open. */
  private async readingOrderCatalog(): Promise<{ url: string; title: string }[]> {
    return this.cachedList(
      "cbo_catalog",
      6 * 60 * 60 * 1000,
      () => withTimeout(this.fetchReadingOrderCatalog(), 12, "Reading orders"),
      DEFAULT_ORDER_URLS,
    );
  }

  private async fetchReadingOrderCatalog(): Promise<{ url: string; title: string }[]> {
    // Index pages first so each group keeps the site's curated order; the
    // root page's latest orders are only appended when they are new.
    const pages = [
      "https://comicbookreadingorders.com/marvel/",
      "https://comicbookreadingorders.com/dc/",
      "https://comicbookreadingorders.com/other/",
      "https://comicbookreadingorders.com/",
    ];
    const orders: { url: string; title: string }[] = [];
    const seenUrls = new Set<string>();
    for (const page of pages) {
      try {
        const [response, data] = await withTimeout(
          Application.scheduleRequest({ url: page, method: "GET" }),
          8,
          page,
        );
        if (response.status !== 200) continue;
        for (const order of parseCboIndex(Application.arrayBufferToUTF8String(data))) {
          if (seenUrls.has(order.url)) continue;
          seenUrls.add(order.url);
          orders.push(order);
        }
      } catch {
        // One failing page does not sink the section.
      }
    }
    for (const config of await getReadingOrderConfigs()) {
      if (!seenUrls.has(config.url)) {
        seenUrls.add(config.url);
        orders.push({ url: config.url, title: config.title });
      }
    }
    if (orders.length === 0) {
      orders.push(DEFAULT_ORDER_URLS[0]);
    }
    return orders;
  }

  async getPopularSectionItems(
    _section: DiscoverSection,
  ): Promise<PagedResults<DiscoverSectionItem>> {
    const $ = await this.fetchCheerio({ url: baseUrl, method: "GET" });
    const items: DiscoverSectionItem[] = [];

    $(".poster.grid-item").each((_, element) => {
      const unit = $(element);
      const title = unit.find(".poster__title").text().trim();
      const imgEl = unit.find(".poster__img img");
      const image = absoluteUrl(imgEl.attr("data-src") || imgEl.attr("data-lazy-src") || imgEl.attr("src"));
      const mangaId = parseMangaId(unit.attr("href"));
      const rating = unit.find(".poster__label--rate").text().trim();
      if (title && mangaId) {
        items.push({
          mangaId,
          imageUrl: image,
          title,
          supertitle: rating ? `Rating: ${rating}` : undefined,
          type: "featuredCarouselItem",
        });
      }
    });

    const hasNextPage = !!$(".panel-page-number .page-blue").next().length;
    return { items, metadata: hasNextPage ? { page: 2, collectedIds: [] } : undefined };
  }

  /** /watched/ — what the community is reading right now. */
  async getPopularNowSectionItems(
    _section: DiscoverSection,
  ): Promise<PagedResults<DiscoverSectionItem>> {
    return this.cachedSectionItems(
      "bc_popular_now_items",
      60 * 60 * 1000,
      async () => {
        const $ = await this.fetchCheerio({
          url: new URLBuilder(baseUrl).addPath("watched").addPath("").build(),
          method: "GET",
        });
        return parsePosterItems($);
      },
    );
  }

  async getNewComicsSectionItems(
    _section: DiscoverSection,
  ): Promise<PagedResults<DiscoverSectionItem>> {
    const request = {
      url: baseUrl,
      method: "GET",
    };
    const $ = await this.fetchCheerio(request);
    const items: DiscoverSectionItem[] = [];

    $("#content-load .latest.grid-item").each((_, element) => {
      const unit = $(element);
      const title = unit.find(".latest__title a").clone().children().remove().end().text().trim();
      const imgEl = unit.find(".latest__img img");
      const image = absoluteUrl(imgEl.attr("data-src") || imgEl.attr("src"));
      const mangaId = parseMangaId(unit.find(".latest__title a").attr("href"));
      const latestChapter = unit.find(".latest__chapter a").text().trim();
      if (title && mangaId) {
        items.push({
          mangaId,
          imageUrl: image,
          title,
          subtitle: latestChapter,
          type: "simpleCarouselItem",
        });
      }
    });

    const hasNextPage = !!$(".pagination__btn-loader a").length;
    return { items };
  }

  async getGenreSectionItems(
    _section: DiscoverSection,
  ): Promise<PagedResults<DiscoverSectionItem>> {
    const genres = BC_GENRES;

    return {
      items: genres.map((genre) => ({
        type: "genresCarouselItem" as const,
        searchQuery: {
          title: "",
          metadata: {
            page: 1,
            collectedIds: [] as string[],
            genre: genre.path,
            folderUrl: "",
            readingOrderGroup: "",
          },
        },
        name: genre.value,
        metadata: { page: 1 },
      })),
    };
  }

  /** Community-curated comic folders, from the /folder/ hub. */
  async getFoldersSectionItems(
    _section: DiscoverSection,
  ): Promise<PagedResults<DiscoverSectionItem>> {
    return this.cachedSectionItems(
      "bc_folders_items",
      6 * 60 * 60 * 1000,
      async () => {
        const $ = await this.fetchCheerio({
          url: new URLBuilder(baseUrl).addPath("folder").addPath("").build(),
          method: "GET",
        });

        const items: DiscoverSectionItem[] = [];
        $("a.folder-tile__link").each((_, element) => {
          const tile = $(element);
          const href = tile.attr("href");
          if (!href) return;
          const name = tile.find(".folder-tile__title").text().trim();
          const meta = tile.find(".folder-tile__meta").text().trim();
          if (!name) return;
          items.push({
            type: "genresCarouselItem" as const,
            searchQuery: {
              title: "",
              metadata: {
                page: 1,
                collectedIds: [] as string[],
                genre: "",
                folderUrl: absoluteUrl(href),
                readingOrderGroup: "",
              },
            },
            name,
            metadata: { page: 1 },
          });
        });
        return items;
      },
    );
  }



  getMangaShareUrl(mangaId: string): string {
    if (isVirtualReadingOrder(mangaId)) {
      return getOrderFromRegistry(mangaId)?.url ?? `${baseUrl}/`;
    }
    return mangaUrl(mangaId);
  }

  async getManagedLibraryCollections(): Promise<ManagedCollection[]> {
    return getReadingOrderConfigs();
  }

  async getSourceMangaInManagedCollection(
    managedCollection: ManagedCollection,
  ): Promise<SourceManga[]> {
    const config = (await getReadingOrderConfigs()).find((c) => c.id === managedCollection.id);
    if (!config) return [];
    return getOrderedSeries(config, (request) => this.fetchCheerio(request));
  }

  async commitManagedCollectionChanges(
    changeset: ManagedCollectionChangeset,
  ): Promise<void> {
    commitReadingOrderChanges(
      changeset.collection.id,
      changeset.additions,
      changeset.deletions,
    );
  }

  // Managed collections API v2 (newer app builds call these; the v1 methods
  // above are kept for older builds). Same reading-order engine underneath.

  async getManagedCollections(): Promise<ManagedCollection[]> {
    return getReadingOrderConfigs();
  }

  async getManagedCollectionItems(
    collections: { id: string; title: string }[],
  ): Promise<{ collectionId: string; items: SourceManga[] }[]> {
    const configs = await getReadingOrderConfigs();
    const items: { collectionId: string; items: SourceManga[] }[] = [];
    for (const collection of collections) {
      const config = configs.find((c) => c.id === collection.id);
      items.push({
        collectionId: collection.id,
        items: config
          ? await getOrderedSeries(config, (request) => this.fetchCheerio(request))
          : [],
      });
    }
    return items;
  }

  async applyManagedCollectionChanges(
    changes: {
      id: string;
      type: "add" | "remove" | "move";
      to?: { id: string; title: string };
      from?: { id: string; title: string };
      sourceManga: SourceManga;
    }[],
  ): Promise<{ changeId: string; reason: string }[]> {
    const failures: { changeId: string; reason: string }[] = [];
    for (const change of changes) {
      try {
        if (change.type === "add" && change.to) {
          commitReadingOrderChanges(change.to.id, [change.sourceManga], []);
        } else if (change.type === "remove" && change.from) {
          commitReadingOrderChanges(change.from.id, [], [change.sourceManga]);
        } else {
          failures.push({ changeId: change.id, reason: "move is not supported for reading orders" });
        }
      } catch (error) {
        failures.push({ changeId: change.id, reason: String(error) });
      }
    }
    return failures;
  }

  async getSettingsForm(): Promise<Form> {
    return new BCSettingsForm();
  }

  async saveCloudflareBypassCookies(cookies: Cookie[]): Promise<void> {
    for (const cookie of this.cookieStorageInterceptor.cookies) {
      this.cookieStorageInterceptor.deleteCookie(cookie);
    }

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

    return cheerio.load(html);
  }
}

/**
 * Shape of the reader page's window.__DATA__ payload. Only the fields the
 * source consumes are typed; the site ships more.
 */
interface BCReaderData {
  news_id?: number | string;
  chapter_id?: number | string;
  pages?: number;
  images?: string[];
  /** Proof-of-work seed (hex). */
  rk?: string;
  /** Proof-of-work difficulty (leading zero bits, 8..14). */
  rv?: number | string;
  /** Proof-of-work variant ("e" or "r"). */
  rp?: string;
}

/**
 * Mirrors the site reader's proof-of-work: find the nonce where the first
 * 32-bit word of SHA-256("<seed>|<salt>|<type>|<nonce>") has `difficulty`
 * leading zero bits. Difficulty is clamped to 8..14, so a solve takes at
 * most ~16k hashes.
 */
function solveProofOfWork(seed: string, salt: string, type: string, difficulty: number): number {
  const prefix = `${seed}|${salt}|${type}|`;
  let nonce = 0;
  for (;;) {
    for (let batch = 0; batch < 256; batch++, nonce++) {
      const first = sha256FirstWord(prefix + nonce);
      const passes = difficulty >= 32 ? first === 0 : first >>> (32 - difficulty) === 0;
      if (passes) {
        return nonce;
      }
    }
  }
}

/** 16-character lowercase hex string, like the site's _bcRandHex(16). */
function randomHex(length: number): string {
  let hex = "";
  while (hex.length < length) {
    hex += Math.floor(Math.random() * 256)
      .toString(16)
      .padStart(2, "0");
  }
  return hex.slice(0, length);
}

/** Poster-grid cards (homepage popular block, /watched/ listings). */
function parsePosterItems($: CheerioAPI): DiscoverSectionItem[] {
  const items: DiscoverSectionItem[] = [];
  $("a.poster.grid-item, div.poster.grid-item").each((_, element) => {
    const unit = $(element);
    const title = unit.find(".poster__title").text().trim();
    const imgEl = unit.find(".poster__img img");
    const image = absoluteUrl(imgEl.attr("data-src") || imgEl.attr("data-lazy-src") || imgEl.attr("src"));
    const mangaId = parseMangaId(unit.attr("href") || unit.find("a[href]").first().attr("href"));
    const rating = unit.find(".poster__label--rate").text().trim();
    if (!title || !mangaId) return;
    items.push({
      mangaId,
      imageUrl: image,
      title,
      supertitle: rating ? `Rating: ${rating}` : undefined,
      type: "featuredCarouselItem",
    });
  });
  return items;
}

/** Comic cards on a folder page. */
function parseFolderPosters($: CheerioAPI): SearchResultItem[] {
  const items: SearchResultItem[] = [];
  const seen = new Set<string>();
  $("div.poster.folder-item").each((_, element) => {
    const unit = $(element);
    const link = unit.find("a[href]").first();
    const mangaId = parseMangaId(link.attr("href"));
    const title = unit.find(".poster__title").text().trim();
    const image = absoluteUrl(unit.find(".poster__img img").attr("src"));
    if (!mangaId || !title || seen.has(mangaId)) return;
    seen.add(mangaId);
    items.push({ mangaId, title, imageUrl: image });
  });
  return items;
}


/** One chip per publisher group; a chip lists that group's orders as series. */
function readingOrderChips(orders: { url: string }[]): DiscoverSectionItem[] {
  return readingOrderGroups(orders).map(({ group, count }) => ({
    type: "genresCarouselItem" as const,
    searchQuery: {
      title: "",
      metadata: {
        page: 1,
        collectedIds: [] as string[],
        genre: "",
        folderUrl: "",
        readingOrderGroup: group,
      },
    },
    name: `${readingOrderGroupName(group)} (${count})`,
    metadata: { page: 1 },
  }));
}

/** Reading-order links on comicbookreadingorders.com's index. */
export function parseCboIndex(html: string): { url: string; title: string }[] {
  const $ = cheerio.load(html);
  const out: { url: string; title: string }[] = [];
  const seen = new Set<string>();
  $("a[href*='reading-order']").each((_, element) => {
    const href = $(element).attr("href");
    if (!href) return;
    const absolute = href.startsWith("http")
      ? href
      : `https://comicbookreadingorders.com/${href.replace(/^\/+/, "")}`;
    // In-page anchors ("...part-7/#avengers-disassembled") are the same order.
    const url = absolute.replace(/#.*$/, "");
    if (!url.includes("reading-order") || seen.has(url)) return;
    seen.add(url);
    const raw = $(element).text().trim() ||
      url.split("/").filter(Boolean).pop()?.replace(/-reading-order\/?$/i, "").replace(/-/g, " ") || "";
    const title = raw.replace(/\s+reading order\s*$/i, "").trim() || raw;
    if (!title) return;
    out.push({ url, title });
  });
  return out.sort((a, b) => a.title.localeCompare(b.title));
}

function parseMangaId(href: string | undefined): string | undefined {
  if (!href) return undefined;
  const slug = cleanMangaId(href);
  return slug.length > 0 ? toMangaId(slug) : undefined;
}

const SAFE_ID = /^[A-Za-z0-9-]+$/;
const ENCODED_ID = /^(\d*)-?hx-([0-9a-f]+)$/i;

function toMangaId(slug: string): string {
  if (SAFE_ID.test(slug)) return slug;

  const newsId = /^(\d+)-/.exec(slug)?.[1] ?? "";
  const rest = newsId ? slug.slice(newsId.length + 1) : slug;
  return `${newsId}-hx-${toHex(rest)}`;
}

function toSlug(mangaId: string): string {
  const id = cleanMangaId(mangaId);
  const match = ENCODED_ID.exec(id);
  if (!match) return id;

  const rest = fromHex(match[2]);
  return match[1] ? `${match[1]}-${rest}` : rest;
}

function toHex(value: string): string {
  let hex = "";
  for (let i = 0; i < value.length; i++) {
    hex += value.charCodeAt(i).toString(16).padStart(4, "0");
  }
  return hex;
}

function fromHex(hex: string): string {
  let value = "";
  for (let i = 0; i + 4 <= hex.length; i += 4) {
    value += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
  }
  return value;
}

function cleanMangaId(mangaId: string): string {
  return mangaId
    .trim()
    .replace(/^https?:/i, "")
    .replace(/^\/\/[^/]+/, "")
    .replace(/[?#].*$/, "")
    .replace(/^\/+/, "")
    .replace(/\.html?$/i, "")
    .replace(/\/+$/, "")
    .trim();
}

function mangaUrl(mangaId: string): string {
  const path = toSlug(mangaId).split("/").map(encodeURIComponent).join("/");
  return `${baseUrl}/${path}.html`;
}

function parseNewsId(mangaId: string): string | undefined {
  return /^(\d+)/.exec(toSlug(mangaId))?.[1];
}

function absoluteUrl(raw: string | undefined): string {
  const url = (raw ?? "").replace(/\\\//g, "/").trim();
  if (!url) return "";
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith("//")) return `https:${url}`;
  return `${baseUrl}/${url.replace(/^\/+/, "")}`;
}

function isBotCheckPage(html: string): boolean {
  return (
    /\.open\(\s*["']POST["']\s*,\s*["']\/_v["']/.test(html) ||
    (html.includes("pow_nonce") && html.includes("pow_hash"))
  );
}

function parsePublishDate(date: string | undefined): Date | undefined {
  const match = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec((date ?? "").trim());
  if (!match) return undefined;

  const [, day, month, year] = match;
  return new Date(`${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`);
}

function hasNextPage($: CheerioAPI): boolean {
  const currentPage = parseInt($(".pagination__pages > span").first().text()) || 1;
  return (
    $(".pagination__pages > a").filter((_, el) => {
      const pageNum = parseInt($(el).text());
      return !isNaN(pageNum) && pageNum > currentPage;
    }).length > 0
  );
}

function relaxSearchTitle(title: string): string {
  return title
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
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

export const BC = new BCExtension();
