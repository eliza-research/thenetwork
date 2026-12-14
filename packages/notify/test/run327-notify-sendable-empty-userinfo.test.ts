import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-empty-userinfo", () => {
  test("notify-sendable-empty-userinfo", () => {
    expect(() => assertSendableUrl("https://@ntwrk.party/t/T-234567")).toThrow(/userinfo/); expect(() => assertSendableUrl("https://:pass@ntwrk.party/t/T-234567")).toThrow(/userinfo/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-234567")).toBe("https://ntwrk.party/t/T-234567");
  });
});
