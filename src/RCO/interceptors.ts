import { PaperbackInterceptor, Request, Response } from "@paperback/types";
import { decodeUrl } from "../utils/base64-url";

const ENCODED_BASE_URL = "aHR0cHM6Ly9yZWFkY29taWNzb25saW5lLnJ1";
const ENCODED_CDN_URL = "aHR0cHM6Ly9jZG4ucmVhZGNvbWljc29ubGluZS5ydQ==";

const HTML_ACCEPT =
  "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8";
const IMAGE_ACCEPT =
  "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8";

const IMAGE_MIN_INTERVAL_MS = 150;

export class ReadComicsOnlineInterceptor extends PaperbackInterceptor {
  private userAgentOverride?: string;

  /** Page whose images are expected next (comic or reader page). */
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
    const cdn = decodeUrl(ENCODED_CDN_URL);
    const isImage = isImageRequest(request.url);
    const onCdn = request.url.startsWith(cdn);

    request.headers = {
      ...request.headers,
      "user-agent": this.userAgentOverride ?? (await Application.getDefaultUserAgent()),
      accept: isImage ? IMAGE_ACCEPT : HTML_ACCEPT,
      "accept-language": "en-US,en;q=0.9",
      // Mirror the sec-fetch metadata a real browser would send. Page images
      // and covers sit on the CDN subdomain (same-site), the rest is
      // same-origin.
      "sec-fetch-dest": isImage ? "image" : request.method.toUpperCase() === "POST" ? "empty" : "document",
      "sec-fetch-mode": isImage ? "no-cors" : "navigate",
      "sec-fetch-site": isImage ? (onCdn ? "same-site" : "same-origin") : "same-origin",
    };

    if (isImage && onCdn) {
      // The CDN edge rejects requests that combine a Referer header with a
      // browser user agent (soft-block: 403 on covers/pages). Either header
      // alone passes, so CDN image requests go out without a referer.
      delete request.headers.referer;
    } else {
      // An explicitly set referer (e.g. the comic or reader page) wins.
      request.headers.referer = request.headers?.referer ?? this.readerReferer ?? `${base}/`;
    }

    if (isImage) {
      // The CDN throttles aggressive bursts; space image loads out.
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
    if (isImageRequest(request.url) && response.status === 429) {
      await Application.sleep(1);
      try {
        const [retryResponse, retryData] =
          await Application.scheduleRequest(request);
        if (retryResponse.status === 200 && retryData.byteLength > 0) {
          return retryData;
        }
      } catch {
        /* keep the original response */
      }
    }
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

function isImageRequest(url: string): boolean {
  return /\.(?:jpe?g|png|webp|gif|avif)(?:[?#]|$)/i.test(url);
}
