import { describe, expect, test } from "vitest";
import { buttonPageLink } from "../src/links.ts";

describe("notify-buttonpage-https-base", () => {
  test("notify-buttonpage-https-base", () => {
    expect(() => buttonPageLink("T-234567", "http://ntwrk.party")).toThrow(/https/); expect(() => buttonPageLink("T-234567", "ntwrk.party")).toThrow(/https/);
    expect(buttonPageLink("T-234567")).toContain("https://ntwrk.party/"); expect(buttonPageLink("T-234567", "https://example.com")).toContain("https://example.com/"); expect(buttonPageLink("T-234567", " https://example.com ")).toBe(buttonPageLink("T-234567", "https://example.com")); expect(() => buttonPageLink("T-234567", " http://example.com ")).toThrow(/https/);
  });
});
