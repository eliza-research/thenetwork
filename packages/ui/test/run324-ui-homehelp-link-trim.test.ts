import { describe, expect, test } from "vitest";
import { parseHomeHelpLink } from "../src/api/homeHelp.ts";

describe("ui-homehelp-link-trim", () => {
  test("ui-homehelp-link-trim", () => {
    const code = "hh_" + "a".repeat(32);
    expect(parseHomeHelpLink(`  ${code}-3  `)).toMatchObject({ wellFormed: true, link: { id: code, revision: 3 } });
    expect(parseHomeHelpLink(`${code}-3`)).toMatchObject({ wellFormed: true, link: { id: code, revision: 3 } });
    expect(parseHomeHelpLink("not a link")).toMatchObject({ wellFormed: false });
  });
});
