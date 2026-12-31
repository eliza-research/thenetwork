import { describe, expect, test } from "vitest";
import { objectivesFor } from "../src/packs/network/taxonomy.ts";

describe("intellectual salon objective spellings", () => {
  test.each([
    "join a book club",
    "join a book-club",
    "join book clubs",
    "find a reading group",
    "find a reading-group",
    "find reading groups",
    "find a study group",
    "find a study-group",
    "find study groups",
  ])("%s resolves to intellectual_salon", (text) => {
    expect(objectivesFor(text).map((o) => o.id)).toContain("intellectual_salon");
  });

  test.each(["join a book-clubhouse", "find a study-groupie"])(
    "%s does not resolve to intellectual_salon",
    (text) => {
      expect(objectivesFor(text).map((o) => o.id)).not.toContain("intellectual_salon");
    },
  );
});
