import { describe, expect, test } from "vitest";
import { assertSendableUrl, MAX_URL_CHARS } from "../src/links.ts";

describe("notify-sendable-encoded-length", () => {
  test("notify-sendable-encoded-length", async () => {
    const raw = "https://ntwrk.party/" + "é".repeat(60);
    expect(raw.length).toBeLessThanOrEqual(MAX_URL_CHARS);
    expect(() => assertSendableUrl(raw)).toThrow(/url longer/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toContain("T-7F3K9Q");
  });
});
