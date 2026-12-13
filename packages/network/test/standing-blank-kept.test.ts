import { describe, expect, test } from "vitest";
import { STANDING_COPY } from "../src/standing-intents.ts";

describe("standing blank summary slots", () => {
  test("kept, renewal and listLine read as your search", () => {
    expect(STANDING_COPY.kept("  ", 0)).toContain("Kept: \u201cyour search\u201d.");
    expect(STANDING_COPY.renewal("", 0)).toContain("Still looking for \u201cyour search\u201d?");
    expect(STANDING_COPY.listLine({ ref: "INT-ABCD", number: 1, kind: "want", summary: " ", status: "active", inProgress: false, endsAt: null }, false)).toBe("1. your search \u00b7 active \u00b7 INT-ABCD");
    expect(STANDING_COPY.kept("Chess", 0)).toContain("Kept: \u201cChess\u201d.");
  });
});
