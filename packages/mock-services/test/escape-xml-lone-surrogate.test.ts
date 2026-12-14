import { describe, expect, test } from "vitest";
import { escapeXml } from "../src/http-helpers.ts";

describe("escapeXml lone surrogates", () => {
  test("unpaired surrogates are dropped", () => {
    expect(escapeXml("a\uD800b")).toBe("ab");
    expect(escapeXml("a\uDC00b")).toBe("ab");
    expect(escapeXml("\uD800\uD800\uDC00")).toBe("\uD800\uDC00");
  });
  test("valid pairs, entities and control removal still hold", () => {
    expect(escapeXml("party \uD83C\uDF89 <&>")).toBe("party \uD83C\uDF89 &lt;&amp;&gt;");
    expect(escapeXml("a\u0007b\uFFFEc")).toBe("abc");
    expect(escapeXml("\"quoted\" 'x'")).toBe("&quot;quoted&quot; &apos;x&apos;");
  });
});
