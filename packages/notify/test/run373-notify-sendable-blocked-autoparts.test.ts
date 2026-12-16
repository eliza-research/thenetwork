import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-autoparts", () => {
  test("notify-sendable-blocked-autoparts", () => {
    expect(() => assertSendableUrl("https://autozone.com/abc", ["autozone.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://oreillyauto.com/abc", ["oreillyauto.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://advanceautoparts.com/abc", ["advanceautoparts.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://napaonline.com/abc", ["napaonline.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://midas.com/abc", ["midas.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://jiffylube.com/abc", ["jiffylube.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://valvoline.com/abc", ["valvoline.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://pepboys.com/abc", ["pepboys.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.autozone.com/abc", ["app.autozone.com"])).toThrow(/blocked host/); expect(assertSendableUrl("https://evilautozone.com/abc", ["evilautozone.com"])).toBe("https://evilautozone.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://autozone.com./abc", ["autozone.com."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/);
    expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q");
  });
});
