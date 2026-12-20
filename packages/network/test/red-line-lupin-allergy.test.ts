import { describe, expect, test } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";

describe("extractRedLineTags lupin allergy", () => {
  test("a lupin allergy reads as a severe allergen like sesame", () => {
    expect(extractRedLineTags("I have a sesame allergy")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a lupin allergy")).toContain("severe_allergen");
    expect(extractRedLineTags("I'm allergic to lupin")).toContain("severe_allergen");
    expect(extractRedLineTags("I have an allergy to lupin")).toContain("severe_allergen");
    expect(extractRedLineTags("no allergies, except lupin allergy")).toContain("severe_allergen");
  });

  test("negated forms and liking lupin stay unread", () => {
    expect(extractRedLineTags("I'm not allergic to lupin")).not.toContain("severe_allergen");
    expect(extractRedLineTags("I like lupin beans")).not.toContain("severe_allergen");
  });
});
