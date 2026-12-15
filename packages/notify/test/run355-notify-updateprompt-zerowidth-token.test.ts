import { describe, expect, test } from "vitest";
import { updatePrompt } from "../src/links.ts";

describe("notify-updateprompt-zerowidth-token", () => {
  test("notify-updateprompt-zerowidth-token", () => {
    { expect(updatePrompt("T-\u200b7F3K9Q")).toContain("T-7F3K9Q"); }
    { expect(updatePrompt("T-7F3K9Q")).toContain("T-7F3K9Q"); expect(() => updatePrompt("T-7F3K9")).toThrow(/not a task token/); }
  });
});
