import { describe, expect, it } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("extractMemberRedLines vegan hierarchy", () => {
  it("a vegan red line is also vegetarian", () => {
    const lines = extractMemberRedLines([{ tags: ["vegan"], value: "" }]);
    expect(lines.vegan).toBe(true);
    expect(lines.vegetarian).toBe(true);
  });

  it("a vegetarian red line alone is not vegan", () => {
    const lines = extractMemberRedLines([{ tags: ["vegetarian"], value: "" }]);
    expect(lines.vegetarian).toBe(true);
    expect(lines.vegan).toBe(false);
  });
});
