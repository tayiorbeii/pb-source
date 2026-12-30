import type { JSONObject } from "@paperback/types";

export interface Metadata extends JSONObject {
  page?: number;
  collectedIds?: string[];
  /** Genre path (as used in /genres/<path> URLs) when a genre filter is set. */
  genre?: string;
  /** Absolute folder listings URL when browsing a folder. */
  folderUrl?: string;
  /** Publisher group id ("marvel" | "dc" | "other") when browsing reading orders. */
  readingOrderGroup?: string;
}
