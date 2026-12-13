import { describe, expect, it } from "vitest";
import { STANDING_COPY, type StandingEntry } from "../src/standing-intents.ts";

const entry = (over: Partial<StandingEntry>): StandingEntry => ({
  ref: "INT-ABCDABCDABCD", number: 1, kind: "want", summary: "Chess", status: "active", inProgress: false, endsAt: null, ...over,
});

describe("standing date guards", () => {
  it("a non-finite date or invalid timezone falls back instead of throwing", () => {
    expect(STANDING_COPY.kept("Chess", Number.NaN)).toContain("until a later date.");
    expect(STANDING_COPY.renewal("Chess", Date.UTC(2027, 0, 5), "Not/AZone")).toContain("it ends on Jan 4.");
    expect(STANDING_COPY.listLine(entry({ endsAt: Number.NaN }), true)).not.toContain("ends");
    expect(STANDING_COPY.listLine(entry({ number: Number.NaN, summary: " ", ref: " " }), false)).toBe("1. your search · active");
  });
  it("controls: real dates/lines are unchanged", () => {
    expect(STANDING_COPY.kept("Chess", Date.UTC(2027, 0, 5))).toContain("until Jan 4.");
    expect(STANDING_COPY.listLine(entry({ endsAt: Date.UTC(2027, 0, 5) }), true))
      .toBe("1. Chess · active · ends Jan 4 · INT-ABCDABCDABCD");
  });
});
