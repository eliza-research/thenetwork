import { describe, expect, it } from "vitest";
import { parseHomeHelpLink } from "../src/api/homeHelp.ts";

describe("home-help link fragment", () => {
  it("a blank fragment is a missing link", () => {
    for (const fragment of ["", "   ", "#   ", "%20%20%20", "#%20%09%0A"]) {
      expect(parseHomeHelpLink(fragment)).toEqual({ source: "LinkMissing", wellFormed: false, text: "" });
    }
    expect(parseHomeHelpLink("   ", true).source).toBe("LinkMissing");
  });
  it("a padded real link still parses", () => {
    const code = `hh_${"a".repeat(32)}`;
    expect(parseHomeHelpLink(`%20%20${code}-1%20`)).toEqual({
      source: "LinkFromAddress", wellFormed: true, link: { id: code, revision: 1 }, text: `${code}-1`,
    });
    expect(parseHomeHelpLink(`  ${code}-1  `)).toEqual({
      source: "LinkFromAddress", wellFormed: true, link: { id: code, revision: 1 }, text: `${code}-1`,
    });
  });
});
