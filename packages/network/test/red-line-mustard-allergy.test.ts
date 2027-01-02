import { describe, expect, test } from "vitest";
import { extractRedLineTags, redLineAdditionStated } from "../src/classify.ts";

describe("mustard allergy red line", () => {
  test("a mustard allergy reads like a sesame allergy", () => {
    expect(extractRedLineTags("I'm allergic to sesame")).toContain("severe_allergen");
    expect(extractRedLineTags("I'm allergic to mustard")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a mustard allergy")).toContain("severe_allergen");
    expect(redLineAdditionStated("I'm allergic to mustard")).toBe(true);
  });

  test("a negated or third-person mustard allergy is not the sender's red line", () => {
    expect(extractRedLineTags("I'm not allergic to mustard")).not.toContain("severe_allergen");
    expect(extractRedLineTags("my brother is allergic to mustard")).not.toContain("severe_allergen");
  });
});
