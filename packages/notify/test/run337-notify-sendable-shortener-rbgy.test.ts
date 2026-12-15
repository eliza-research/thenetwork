import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shortener-rbgy", () => {
  test("notify-sendable-shortener-rbgy", () => {
    expect(() => assertSendableUrl("https://rb.gy/abc", ["rb.gy"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://s.id/abc", ["s.id"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-ABC234")).toContain("ntwrk.party");
  });
});
