import {
  AdvancedSearchForm,
  Section,
  SelectRow,
  type JSONObject,
} from "@paperback/types";

/** Genre path segments as used in /genres/<path> URLs (already URL-encoded). */
export const BC_GENRES: { path: string; value: string }[] = [
  { path: "Action", value: "Action" },
  { path: "Adventure", value: "Adventure" },
  { path: "Anthology", value: "Anthology" },
  { path: "Anthropomorphic", value: "Anthropomorphic" },
  { path: "Biography", value: "Biography" },
  { path: "Children", value: "Children" },
  { path: "Comedy", value: "Comedy" },
  { path: "Crime", value: "Crime" },
  { path: "Drama", value: "Drama" },
  { path: "Family", value: "Family" },
  { path: "Fantasy", value: "Fantasy" },
  { path: "Fighting", value: "Fighting" },
  { path: "Graphic%20Novels", value: "Graphic Novels" },
  { path: "Historical", value: "Historical" },
  { path: "Horror", value: "Horror" },
  { path: "Leading%20Ladies", value: "Leading Ladies" },
  { path: "LGBTQ", value: "LGBTQ" },
  { path: "Literature", value: "Literature" },
  { path: "Manga", value: "Manga" },
  { path: "Martial%20Arts", value: "Martial Arts" },
  { path: "Mature", value: "Mature" },
  { path: "Military", value: "Military" },
  { path: "Mini-Series", value: "Mini-Series" },
  { path: "Movies%20%26amp%3B%20TV", value: "Movies & TV" },
  { path: "Music", value: "Music" },
  { path: "Mystery", value: "Mystery" },
  { path: "Mythology", value: "Mythology" },
  { path: "Personal", value: "Personal" },
  { path: "Political", value: "Political" },
  { path: "Post-Apocalyptic", value: "Post-Apocalyptic" },
  { path: "Psychological", value: "Psychological" },
  { path: "Pulp", value: "Pulp" },
  { path: "Religious", value: "Religious" },
  { path: "Robots", value: "Robots" },
  { path: "Romance", value: "Romance" },
  { path: "School%20Life", value: "School Life" },
  { path: "Sci-Fi", value: "Sci-Fi" },
  { path: "Slice%20of%20Life", value: "Slice of Life" },
  { path: "Sport", value: "Sport" },
  { path: "Spy", value: "Spy" },
  { path: "Superhero", value: "Superhero" },
  { path: "Supernatural", value: "Supernatural" },
  { path: "Suspense", value: "Suspense" },
  { path: "Thriller", value: "Thriller" },
  { path: "Vampires", value: "Vampires" },
  { path: "Video%20Games", value: "Video Games" },
  { path: "War", value: "War" },
  { path: "Western", value: "Western" },
  { path: "Zombies", value: "Zombies" },
];

export interface BCSearchMeta extends JSONObject {
  genre?: string;
}

export class BCSearchForm extends AdvancedSearchForm {
  private genre: string;

  constructor(initialMeta?: BCSearchMeta) {
    super();
    this.genre = initialMeta?.genre ?? "";
  }

  async updateGenre(value: string[]): Promise<void> {
    this.genre = value[0] ?? "";
    this.reloadForm();
  }

  getSearchQueryMetadata() {
    return { genre: this.genre } satisfies BCSearchMeta;
  }

  override getSections() {
    return [
      Section("filters", [
        SelectRow("genre", {
          title: "Genre",
          value: this.genre ? [this.genre] : [],
          options: BC_GENRES.map((g) => ({ id: g.path, title: g.value })),
          minItemCount: 0,
          maxItemCount: 1,
          onValueChange: Application.Selector<
            BCSearchForm,
            (value: string[]) => Promise<void>
          >(this, "updateGenre"),
        }),
      ]),
    ];
  }
}
