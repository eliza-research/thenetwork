import { describe, expect, test } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";
describe("extractRedLineTags nut-free", () => {
  test("nut-free statements read as severe allergen", () => {
    expect(extractRedLineTags("I need nut-free places")).toContain("severe_allergen");
    expect(extractRedLineTags("no nuts for me")).toContain("severe_allergen");
    expect(extractRedLineTags("peanut allergy")).toContain("severe_allergen");
    expect(extractRedLineTags("I love nut butter sandwiches")).not.toContain("severe_allergen");
  });
});
