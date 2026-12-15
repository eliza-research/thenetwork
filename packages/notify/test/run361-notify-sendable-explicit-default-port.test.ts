import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-explicit-default-port", () => {
  test("notify-sendable-explicit-default-port", () => {
    { expect(() => assertSendableUrl("https://ntwrk.party:443/t/T-7F3K9Q")).toThrow(/port/); expect(() => assertSendableUrl("https://ntwrk.party:8443/t/T-7F3K9Q")).toThrow(/port/); }
    { expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q"); }
  });
});
