import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-furniture", () => {
  test("notify-sendable-blocked-furniture", () => {
    expect(() => assertSendableUrl("https://ikea.com/abc", ["ikea.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://ashleyfurniture.com/abc", ["ashleyfurniture.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://crateandbarrel.com/abc", ["crateandbarrel.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://westelm.com/abc", ["westelm.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://potterybarn.com/abc", ["potterybarn.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://rooms2go.com/abc", ["rooms2go.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://raymourflanigan.com/abc", ["raymourflanigan.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://arhaus.com/abc", ["arhaus.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.ikea.com/abc", ["app.ikea.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://ikea.com./abc", ["ikea.com."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://evilikea.com/abc", ["evilikea.com"])).toBe("https://evilikea.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://ikea.com../abc", ["ikea.com.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.ikea.com../abc", ["app.ikea.com.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly../abc", ["bit.ly.."])).toThrow(/public shortener/);
  });
});
