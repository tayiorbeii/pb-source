import { PaperbackInterceptor, Request, Response } from "@paperback/types";
import { decodeUrl } from "../utils/base64-url";

const ENCODED_BASE_URL = "aHR0cHM6Ly9iYXRjYXZlLmJpeg==";

const HTML_ACCEPT =
  "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8";
const IMAGE_ACCEPT =
  "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8";

/**
 * The image host soft-blocks requests it considers automated: instead of a
 * 403 it serves a valid image of the correct dimensions whose pixels are
 * noise. Image requests therefore have to look exactly like the ones the
 * site's own reader emits: image Accept header, sec-fetch metadata, the
 * reader page as referer, and a lazy-loading-like pace.
 */
const IMAGE_MIN_INTERVAL_MS = 250;

export class CaveInterceptor extends PaperbackInterceptor {
  private userAgentOverride?: string;

  /** Reader page of the most recent chapter details fetch. */
  private readerReferer?: string;

  private reserveChain: Promise<number> = Promise.resolve(0);
  private nextImageAt = 0;

  setUserAgent(userAgent: string): void {
    this.userAgentOverride = userAgent;
  }

  setReaderReferer(url: string): void {
    this.readerReferer = url;
  }

  override async interceptRequest(request: Request): Promise<Request> {
    const base = decodeUrl(ENCODED_BASE_URL);
    const isImage = isImageRequest(request.url);
    const isPost = request.method.toUpperCase() === "POST";

    request.headers = {
      ...request.headers,
      origin: request.headers?.origin ?? `${base}/`,
      // An explicitly set referer (e.g. the reader page) wins over the default.
      referer:
        request.headers?.referer ??
        (isImage ? this.readerReferer ?? `${base}/` : `${base}/`),
      "user-agent": this.userAgentOverride ?? (await Application.getDefaultUserAgent()),
      accept: isImage ? IMAGE_ACCEPT : HTML_ACCEPT,
      "accept-language": "en-US,en;q=0.9",
      // Mirror the sec-fetch metadata a real browser would send.
      "sec-fetch-dest": isImage ? "image" : isPost ? "empty" : "document",
      "sec-fetch-mode": isImage ? "no-cors" : isPost ? "cors" : "navigate",
      "sec-fetch-site": isImage ? "same-site" : "same-origin",
      "x-requested-with": "com.batcave.android",
    };

    if (isImage) {
      // The real reader lazy-loads pages a couple at a time; do not burst.
      const wait = await this.reserveImageSlot();
      if (wait > 0) {
        await Application.sleep(wait / 1000);
      }
    }
    return request;
  }

  override async interceptResponse(
    request: Request,
    response: Response,
    data: ArrayBuffer,
  ): Promise<ArrayBuffer> {
    return data;
  }

  private reserveImageSlot(): Promise<number> {
    this.reserveChain = this.reserveChain.then(() => {
      const now = Date.now();
      const wait = Math.max(0, this.nextImageAt - now);
      this.nextImageAt =
        Math.max(now, this.nextImageAt) + IMAGE_MIN_INTERVAL_MS;
      return wait;
    });
    return this.reserveChain;
  }
}

export function isImageRequest(url: string): boolean {
  return /\.(?:jpe?g|png|webp|gif|avif)(?:[?#]|$)/i.test(url);
}
