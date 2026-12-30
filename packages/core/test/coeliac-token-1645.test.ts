import { describe, expect, test } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("extractMemberRedLines coeliac spelling", () => {
  test("the coeliac spelling sets the gluten-free red line like celiac", () => {
    expect(extractMemberRedLines([{ tags: ["coeliac"], value: "" }]).glutenFree).toBe(true);
    expect(extractMemberRedLines([{ tags: [], value: "coeliac" }]).glutenFree).toBe(true);
    expect(extractMemberRedLines([{ tags: ["celiac"], value: "" }]).glutenFree).toBe(true);
  });

  test("an unrelated tag still sets no red line", () => {
    expect(extractMemberRedLines([{ tags: ["book_club"], value: "" }]).hasVenueRedLines).toBe(false);
  });
});
