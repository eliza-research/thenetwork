import { describe, expect, test } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";

describe("allergy red lines stated as nouns", () => {
  test("a plain dairy, egg, sesame, soy, or fish allergy reads as a severe-allergen red line", () => {
    for (const text of [
      "I have a dairy allergy",
      "I have an egg allergy",
      "sesame allergy here",
      "I have a soy allergy",
      "fish allergy",
      "I have an allergy to dairy",
      "allergy to sesame",
    ]) {
      expect(extractRedLineTags(text), text).toContain("severe_allergen");
    }
  });

  test("the adjective and peanut forms keep reading as before", () => {
    expect(extractRedLineTags("I'm allergic to dairy")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a peanut allergy")).toContain("severe_allergen");
    expect(extractRedLineTags("severe peanut allergy")).toContain("severe_allergen");
  });

  test("saying there are no allergies still records no allergen red line", () => {
    expect(extractRedLineTags("no allergies")).not.toContain("severe_allergen");
    expect(extractRedLineTags("I have no food allergies")).not.toContain("severe_allergen");
  });
});
