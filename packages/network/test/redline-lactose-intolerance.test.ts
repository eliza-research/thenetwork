import { describe, expect, test } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";
describe("extractRedLineTags lactose intolerance", () => {
  test("case", () => {
    expect(extractRedLineTags("I am lactose intolerant")).toContain("severe_allergen");
    expect(extractRedLineTags("I have lactose intolerance")).toContain("severe_allergen");
    expect(extractRedLineTags("I am not lactose intolerant")).not.toContain("severe_allergen");
    expect(extractRedLineTags("my sister is lactose intolerant")).not.toContain("severe_allergen");
  });
});
