import { PaperbackInterceptor, Request, Response } from "@paperback/types";
import { decodeUrl } from "../utils/base64-url";

const ENCODED_BASE_URL = "aHR0cHM6Ly9iYXRjYXZlLmJpeg==";

export class CaveInterceptor extends PaperbackInterceptor {
  private userAgentOverride?: string;

  setUserAgent(userAgent: string): void {
    this.userAgentOverride = userAgent;
  }

  override async interceptRequest(request: Request): Promise<Request> {
    const referer = `${decodeUrl(ENCODED_BASE_URL)}/`;

    request.headers = {
      ...request.headers,
      origin: referer,
      referer: referer,
      "user-agent": this.userAgentOverride ?? (await Application.getDefaultUserAgent()),
      accept:
        "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
      "accept-language": "en-US,en;q=0.5",
      "x-requested-with": "com.batcave.android",
    };
    return request;
  }

  override async interceptResponse(
    request: Request,
    response: Response,
    data: ArrayBuffer,
  ): Promise<ArrayBuffer> {
    return data;
  }
}
