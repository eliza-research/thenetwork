import { describe, expect, test } from "vitest";
import { updatePrompt } from "../src/links.ts";

describe("notify-token-lowercase", () => {
  test("notify-token-lowercase", () => {
    expect(updatePrompt("t-7f3k9q")).toContain("t-7f3k9q");
    expect(() => updatePrompt("T-7F3K9!")).toThrow();
  });
});
