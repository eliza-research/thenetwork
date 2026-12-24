import { describe, expect, test } from "vitest";
import { scrubTagFromAbout } from "../service/profile-about-scrub.ts";

describe("scrubTagFromAbout with trailing parentheticals", () => {
  test("scrubs trailing list items and 'over <term>' immediately before a preserved parenthetical", () => {
    expect(scrubTagFromAbout("I love hiking and coffee (no smoking).", "interest:coffee")).toBe(
      "I love hiking (no smoking).",
    );
    expect(scrubTagFromAbout("Indie movies, hiking, and specialty coffee (no smoking).", "interest:coffee")).toBe(
      "Indie movies, hiking (no smoking).",
    );
    expect(scrubTagFromAbout("Indie movies, coffee (no smoking).", "interest:coffee")).toBe(
      "Indie movies (no smoking).",
    );
    expect(scrubTagFromAbout("Talk about movies over coffee (no smoking).", "interest:coffee")).toBe(
      "Talk about movies (no smoking).",
    );
  });

  test("drops standalone positive clause when its parenthetical is also scrubbed empty", () => {
    expect(scrubTagFromAbout("I love coffee (pour over). Also into hiking.", "interest:coffee")).toBe(
      "Also into hiking.",
    );
    expect(scrubTagFromAbout("I love specialty coffee (pour over).", "interest:coffee")).toBe("");
  });

  test("still preserves negative parentheticals and biographical prose before parentheticals", () => {
    expect(scrubTagFromAbout("Love indie movies (no coffee dates).", "interest:coffee")).toBe(
      "Love indie movies (no coffee dates).",
    );
    expect(scrubTagFromAbout("I work at a coffee roaster (no smoking).", "interest:coffee")).toBe(
      "I work at a coffee roaster (no smoking).",
    );
    expect(scrubTagFromAbout("I don't drink coffee (no smoking).", "interest:coffee")).toBe(
      "I don't drink coffee (no smoking).",
    );
  });
});
