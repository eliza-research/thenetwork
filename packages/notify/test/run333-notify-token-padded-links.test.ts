import { describe, expect, test } from "vitest";
import { buttonPageLink, updatePrompt } from "../src/links.ts";

describe("notify-token-padded-links", () => {
  test("notify-token-padded-links", () => {
    expect(updatePrompt(" T-234567 ")).toContain("T-234567"); expect(updatePrompt(" T-234567 ")).not.toContain(" T-234567 "); expect(buttonPageLink(" T-234567 ")).toContain("https://ntwrk.party/"); expect(buttonPageLink(" T-234567 ")).not.toContain("%20");
    expect(updatePrompt("T-234567")).toContain("T-234567"); expect(() => updatePrompt(" T-23456 ")).toThrow(/task token/);
  });
});
