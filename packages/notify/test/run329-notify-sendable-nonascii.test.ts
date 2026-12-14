import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-nonascii", () => {
  test("notify-sendable-nonascii", () => {
    expect(() => assertSendableUrl("https://chatgpt\u3002com/x")).toThrow(/non-ascii/); expect(() => assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q\u00e9")).toThrow(/non-ascii/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
