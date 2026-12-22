import { describe, expect, test } from "vitest";
import { OPENAI_EXCLUDED, withoutLove } from "../build-plugins.ts";

describe("OpenAI skill copy", () => {
  test("numbered, nested, indented, and capitalised excluded entries are removed", () => {
    const out = withoutLove([
      "Apps: Slop.date (dating), ntwrk.party, and peon.biz.",
      "1. slop.date for dating",
      "   excluded continuation",
      "2. ntwrk.party for work",
      "  - Slop.date nested entry",
      "  - peon.biz nested entry",
      "  | slop.date | dating |",
      "  | peon.biz | work |",
    ].join("\n"));
    expect(out).not.toMatch(OPENAI_EXCLUDED);
    expect(out).toContain("ntwrk.party for work");
    expect(out).toContain("peon.biz nested entry");
    expect(out).toContain("| peon.biz | work |");
  });

  test("ordinary retained entries stay intact", () => {
    const md = "- friends or work\n| peon.biz | work |";
    expect(withoutLove(md)).toBe(md);
  });
});
