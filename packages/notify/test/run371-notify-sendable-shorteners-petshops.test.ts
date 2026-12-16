import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-petshops", () => {
  test("notify-sendable-shorteners-petshops", () => {
    expect(() => assertSendableUrl("https://chewy.com/abc", ["chewy.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://petco.com/abc", ["petco.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://petsmart.com/abc", ["petsmart.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://barkbox.com/abc", ["barkbox.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://tryfi.com/abc", ["tryfi.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://whistle.com/abc", ["whistle.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://tractive.com/abc", ["tractive.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://petcube.com/abc", ["petcube.com"])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.chewy.com/abc", ["app.chewy.com"])).toThrow(/blocked host/);
    expect(assertSendableUrl("https://evilchewy.com/abc", ["evilchewy.com"])).toBe("https://evilchewy.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
