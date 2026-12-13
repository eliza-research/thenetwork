import { describe, expect, test } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";
describe("'meatless' reads as a vegetarian red line", () => {
  test("meatless reads as vegetarian", () => {
    expect(extractRedLineTags("i eat meatless")).toContain("vegetarian");
    expect(extractRedLineTags("i am vegetarian")).toContain("vegetarian");
  });
});
