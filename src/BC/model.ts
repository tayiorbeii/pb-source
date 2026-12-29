import type { JSONObject } from "@paperback/types";

export interface Metadata extends JSONObject {
  page?: number;
  collectedIds?: string[];
  /** Genre path (as used in /genres/<path> URLs) when a genre filter is set. */
  genre?: string;
  /** Absolute folder listings URL when browsing a folder. */
  folderUrl?: string;
  /** Absolute comicbookreadingorders.com page when opening a reading order. */
  readingOrderUrl?: string;
  /** Display title of the reading order (from the CBO index). */
  readingOrderTitle?: string;
}
