import { describe, expect, test } from "vitest";
import { scrubTagFromAbout } from "../service/profile-about-scrub.ts";

describe("scrubTagFromAbout underscore spellings", () => {
  test("an underscore spelling of a removed tag is scrubbed like the spaced spelling", () => {
    expect(scrubTagFromAbout("I love specialty_coffee and hiking.", "interest:coffee")).toBe("I love hiking.");
    expect(scrubTagFromAbout("Indie movies, hiking, and pour_over.", "interest:coffee")).toBe("Indie movies, hiking.");
    expect(scrubTagFromAbout("I love trail_running and movies.", "interest:trail_running")).toBe("I love movies.");
    expect(scrubTagFromAbout("I love specialty_coffee.", "interest:coffee")).toBe("");
  });

  test("the spaced spelling still scrubs the same way", () => {
    expect(scrubTagFromAbout("I love specialty coffee and hiking.", "interest:coffee")).toBe("I love hiking.");
  });

  test("a tag whose slug uses underscores scrubs the spaced spelling in a note", () => {
    expect(scrubTagFromAbout("I love trail running and movies.", "interest:trail_running")).toBe("I love movies.");
    expect(scrubTagFromAbout("I love trail running.", "interest:trail_running")).toBe("");
  });

  test("negations and underscore compounds stay verbatim", () => {
    expect(scrubTagFromAbout("Allergic to specialty_coffee and peanuts.", "interest:coffee")).toBe(
      "Allergic to specialty_coffee and peanuts.",
    );
    expect(scrubTagFromAbout("I love specialty_coffee_table and hiking.", "interest:coffee")).toBe(
      "I love specialty_coffee_table and hiking.",
    );
  });
});
