import { describe, expect, test } from "vitest";
import { OPENAI_EXCLUDED, withoutLove } from "../build-plugins.ts";

describe("withoutLove list items", () => {
  test("a four-space or tab continuation belongs to its list item", () => {
    const md = [
      "- Friends and work",
      "- A note about slop.date",
      "    dating details stay with the item",
      "\tromantic details too",
      "- Keep this one",
      "  with its continuation",
    ].join("\n");
    const out = withoutLove(md);
    expect(out).not.toMatch(OPENAI_EXCLUDED);
    expect(out).toContain("- Keep this one\n  with its continuation");
  });
});
