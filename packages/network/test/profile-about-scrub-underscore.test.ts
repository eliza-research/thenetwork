import { describe, expect, test } from "vitest";
import { scrubTagFromAbout } from "../service/profile-about-scrub.ts";

describe("scrubTagFromAbout underscore slug spellings", () => {
  test("a removed tag written with underscore separators is scrubbed like the spaced spelling", () => {
    expect(scrubTagFromAbout("I love specialty_coffee and hiking.", "interest:coffee")).toBe("I love hiking.");
    expect(scrubTagFromAbout("Indie movies, hiking, and pour_over.", "interest:coffee")).toBe("Indie movies, hiking.");
    expect(scrubTagFromAbout("I love trail_running and movies.", "interest:trail_running")).toBe("I love movies.");
    expect(scrubTagFromAbout("I love specialty coffee and hiking.", "interest:coffee")).toBe("I love hiking.");
  });

  test("negations and underscore compounds mentioning the tag are preserved", () => {
    expect(scrubTagFromAbout("Allergic to specialty_coffee and peanuts.", "interest:coffee"))
      .toBe("Allergic to specialty_coffee and peanuts.");
    expect(scrubTagFromAbout("I love specialty_coffee_table books and hiking.", "interest:coffee"))
      .toBe("I love specialty_coffee_table books and hiking.");
  });
});
