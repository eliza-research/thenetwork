import { describe, expect, test } from "vitest";
import { buttonPageLink, updatePrompt } from "../src/links.ts";

describe("notify-template-token-links", () => {
  test("notify-template-token-links", () => {
    { expect(() => updatePrompt("T-ZZZZZZ")).toThrow(/not a task token/); expect(() => buttonPageLink("T-ZZZZZZ")).toThrow(/not a task token/); }
    { expect(updatePrompt("T-7F3K9Q")).toContain("T-7F3K9Q"); expect(buttonPageLink("T-7F3K9Q")).toContain("T-7F3K9Q"); }
  });
});
