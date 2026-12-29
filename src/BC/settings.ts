import {
  ButtonRow,
  Form,
  InputRow,
  LabelRow,
  Section,
} from "@paperback/types";
import {
  clearMatchCache,
  getReadingOrderUrls,
  setReadingOrderUrls,
} from "./reading-orders";

/**
 * Source settings: paste comicbookreadingorders.com reading-order URLs to
 * expose them as managed collections in the library.
 */
export class BCSettingsForm extends Form {
  private urls: string;

  constructor() {
    super();
    this.urls = getReadingOrderUrls().join("\n");
  }

  async updateUrls(value: string): Promise<void> {
    this.urls = value;
    setReadingOrderUrls(value);
    clearMatchCache();
  }

  async clearCache(): Promise<void> {
    clearMatchCache();
  }

  override getSections() {
    return [
      Section("reading-orders", [
        LabelRow("about", {
          title: "Reading orders",
          subtitle:
            "Paste comicbookreadingorders.com reading order URLs (one per line). Each one appears as a collection in your library, matched against this source, in story order.",
        }),
        InputRow("urls", {
          title: "Reading order URLs",
          value: this.urls,
          onValueChange: Application.Selector<
            BCSettingsForm,
            (value: string) => Promise<void>
          >(this, "updateUrls"),
        }),
        ButtonRow("clear-cache", {
          title: "Clear cached match data",
          onSelect: Application.Selector<
            BCSettingsForm,
            () => Promise<void>
          >(this, "clearCache"),
        }),
      ]),
    ];
  }
}
