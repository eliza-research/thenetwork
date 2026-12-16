import { describe, expect, test } from "vitest";
import { scanSpec } from "../../scan.ts";

describe("scanSpec headings", () => {
  test("a story or rule heading indented by up to three spaces still heads", () => {
    const kinds = scanSpec(" ## Story\n  ### Rule\n   ## Another").map((l) => l.kind);
    expect(kinds).toEqual(["story", "rule", "story"]);
  });

  test("four spaces is an indented code block, not a heading", () => {
    expect(scanSpec("    ## Not a story")[0]?.kind).toBe("prose");
  });
});
