import { describe, expect, test } from "vitest";
import { buttonPageLink } from "../src/links.ts";

describe("notify-buttonpage-base-query", () => {
  test("notify-buttonpage-base-query", async () => {
    expect(() => buttonPageLink("T-7F3K9Q", "https://ntwrk.party/app?x=1")).toThrow(/query or fragment/);
    expect(() => buttonPageLink("T-7F3K9Q", "https://ntwrk.party/#top")).toThrow(/query or fragment/);
    expect(buttonPageLink("T-7F3K9Q", "https://ntwrk.party//")).toContain("https://ntwrk.party/");
    expect(buttonPageLink("T-7F3K9Q", "https://ntwrk.party//")).not.toContain("party//");
  });
});
