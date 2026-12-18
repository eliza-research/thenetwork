import { describe, expect, test } from "vitest";
import { escapeXml } from "@vibestack/thenetwork/http-helpers.ts";
describe("escapeXml control characters", () => {
  test("invalid XML characters are stripped, markup still escaped", () => {
    expect(escapeXml("a\u0000b\u000bc\u001fd")).toBe("abcd");
    expect(escapeXml("<a & \"b\">\t\n")).toBe("&lt;a &amp; &quot;b&quot;&gt;\t\n");
  });
});
