import { describe, expect, it } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("assertSendableUrl host canonicalisation", () => {
  it("accepts an allowed host written with a trailing dot", () => {
    expect(assertSendableUrl("https://chatgpt.com./?prompt=x")).toBe("https://chatgpt.com./?prompt=x");
    expect(assertSendableUrl("https://example.com./x", ["Example.COM."])).toBe("https://example.com./x");
  });
  it("still refuses a shortener written with a trailing dot", () => {
    expect(() => assertSendableUrl("https://bit.ly./abc")).toThrow(/shortener/);
  });
});
