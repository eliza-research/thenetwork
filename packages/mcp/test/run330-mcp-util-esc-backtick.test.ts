import { describe, expect, test } from "vitest";
import { esc } from "../src/util.ts";

describe("mcp-util-esc-backtick", () => {
  test("mcp-util-esc-backtick", () => {
    expect(esc("`")).toBe("&#96;"); expect(esc("a`b")).toBe("a&#96;b");
    expect(esc("<a & \"b\">")).toBe("&lt;a &amp; &quot;b&quot;&gt;");
  });
});
