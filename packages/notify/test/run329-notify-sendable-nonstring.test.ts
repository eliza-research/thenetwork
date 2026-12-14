import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-nonstring", () => {
  test("notify-sendable-nonstring", () => {
    expect(() => assertSendableUrl(["https://ntwrk.party/x"] as never)).toThrow(/url must be a string/);
    expect(assertSendableUrl("https://ntwrk.party/x")).toBe("https://ntwrk.party/x");
  });
});
