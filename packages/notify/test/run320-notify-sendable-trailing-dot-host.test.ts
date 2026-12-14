import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-trailing-dot-host", () => {
  test("notify-sendable-trailing-dot-host", async () => {
    expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/shortener/);
    expect(assertSendableUrl("https://chatgpt.com./?prompt=x")).toContain("chatgpt.com.");
    expect(() => assertSendableUrl("https://evil.example./x", ["bit.ly."])).toThrow(/host not allowed/);
  });
});
