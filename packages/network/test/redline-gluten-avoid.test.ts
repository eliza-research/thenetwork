import { describe, expect, test } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";
describe("extractRedLineTags gluten", () => {
  test("cant-eat and avoid gluten are gluten-free, liking gluten is not", () => {
    expect(extractRedLineTags("I can't eat gluten")).toContain("gluten_free");
    expect(extractRedLineTags("I avoid gluten")).toContain("gluten_free");
    expect(extractRedLineTags("I love gluten")).not.toContain("gluten_free");
  });
});
