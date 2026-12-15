import { describe, expect, test } from "vitest";
import { buttonPageLink, updatePrompt } from "../src/links.ts";

describe("notify-token-dash-variants", () => {
  test("notify-token-dash-variants", () => {
    expect(updatePrompt("T\u20137F3K9Q")).toContain("T-7F3K9Q"); expect(buttonPageLink("T\u20147F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(updatePrompt("T-7F3K9Q")).toContain("T-7F3K9Q"); expect(() => updatePrompt("T\u20137F3K9")).toThrow(/task token/);
  });
});
