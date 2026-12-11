import { describe, expect, it } from "vitest";
import { escapeXml } from "../src/http-helpers.ts";

describe("escapeXml", () => {
  it("drops characters XML 1.0 cannot represent", () => {
    expect(escapeXml("a\u0001b\u000bc\u001fd\ufffee\uffff")).toBe("abcde");
    expect(escapeXml("lone\ud800surrogate\udc00")).toBe("lonesurrogate");
  });

  it("keeps tab, newline, carriage return, and valid astral characters", () => {
    expect(escapeXml("a\tb\nc\rd \u{1f680}")).toBe("a\tb\nc\rd \u{1f680}");
  });

  it("still escapes markup characters", () => {
    expect(escapeXml(`<a href="x">&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&apos;&lt;/a&gt;");
  });
});
