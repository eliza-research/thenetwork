import { describe, expect, test } from "vitest";
import { STANDING_COPY } from "../src/standing-intents.ts";

describe("standing copy non-finite dates", () => {
  test("NaN endsAt/until/deadline print without a date and without throwing", () => {
    const line = STANDING_COPY.listLine(
      { ref: "INT-ABCD", number: 1, kind: "want", summary: "meet people", status: "active", inProgress: false, endsAt: Number.NaN },
      true,
    );
    expect(line).toBe("1. meet people · active · INT-ABCD");
    expect(STANDING_COPY.kept("meet people", Number.NaN)).toBe("Kept: “meet people”. I'll keep looking.");
    expect(STANDING_COPY.renewal("meet people", Number.NaN)).not.toContain("NaN");
    expect(STANDING_COPY.kept("meet people", Date.UTC(2026, 0, 15, 12))).toContain("until Jan 15");
  });
});
