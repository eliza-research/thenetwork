import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";
describe("assertSendableUrl trailing dot host", () => {
  test("trailing-dot allowed host passes, shortener still refused", () => {
    expect(assertSendableUrl("https://chatgpt.com./x")).toBe("https://chatgpt.com./x");
    expect(() => assertSendableUrl("https://bit.ly./x")).toThrow();
    expect(() => assertSendableUrl("https://example.com./x")).toThrow();
  });
});
