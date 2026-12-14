import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-raw-delimiters", () => {
  test("notify-sendable-raw-delimiters", () => {
    expect(() => assertSendableUrl("https://ntwrk.party/t/\"x")).toThrow(/delimiter/); expect(() => assertSendableUrl("https://ntwrk.party/t/<x>")).toThrow(/delimiter/); expect(() => assertSendableUrl("https://ntwrk.party/t/{x}")).toThrow(/delimiter/);
    expect(assertSendableUrl("https://ntwrk.party/t/%22x")).toBe("https://ntwrk.party/t/%22x");
  });
});
