import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-gamepublishers", () => {
  test("notify-sendable-blocked-gamepublishers", () => {
    expect(() => assertSendableUrl("https://ubisoft.com/abc", ["ubisoft.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://activision.com/abc", ["activision.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://square-enix.com/abc", ["square-enix.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://capcom.com/abc", ["capcom.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://sega.com/abc", ["sega.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://konami.com/abc", ["konami.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://valvesoftware.com/abc", ["valvesoftware.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bandainamcoent.com/abc", ["bandainamcoent.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.ubisoft.com/abc", ["app.ubisoft.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://ubisoft.com./abc", ["ubisoft.com."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://evilubisoft.com/abc", ["evilubisoft.com"])).toBe("https://evilubisoft.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://ubisoft.com../abc", ["ubisoft.com.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.ubisoft.com../abc", ["app.ubisoft.com.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly../abc", ["bit.ly.."])).toThrow(/public shortener/);
  });
});
