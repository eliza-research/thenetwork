import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-backslash", () => {
  test("notify-sendable-backslash", () => {
    expect(() => assertSendableUrl("https://ntwrk.party\\t/T-7F3K9Q")).toThrow(/backslash/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
