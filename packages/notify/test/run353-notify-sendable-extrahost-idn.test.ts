import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-extrahost-idn", () => {
  test("notify-sendable-extrahost-idn", () => {
    { expect(assertSendableUrl("https://xn--mnchen-3ya.de/t/T-7F3K9Q", ["m\u00fcnchen.de"])).toBe("https://xn--mnchen-3ya.de/t/T-7F3K9Q"); }
    { expect(() => assertSendableUrl("https://xn--mnchen-3ya.de/t/T-7F3K9Q", ["example.com"])).toThrow(/host not allowed/); }
  });
});
