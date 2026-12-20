import { describe, expect, it } from "vitest";
import { parseHomeHelpLink } from "../src/api/homeHelp.ts";

describe("home-help link fragment", () => {
  it("a blank fragment is a missing link", () => {
    for (const fragment of ["", "   ", "#   "]) {
      expect(parseHomeHelpLink(fragment)).toEqual({ source: "LinkMissing", wellFormed: false, text: "" });
    }
    expect(parseHomeHelpLink("   ", true).source).toBe("LinkMissing");
  });
  it("a padded real link still parses", () => {
    const code = `hh_${"a".repeat(32)}`;
    expect(parseHomeHelpLink(`  ${code}-1  `)).toEqual({
      source: "LinkFromAddress", wellFormed: true, link: { id: code, revision: 1 }, text: `${code}-1`,
    });
  });
});
