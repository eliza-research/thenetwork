import { describe, expect, test } from "vitest";
import { sendOutcomes } from "./ops.ts";

describe("sendOutcomes", () => {
  test("a non-finite or negative status count contributes nothing, not NaN totals", () => {
    expect(sendOutcomes({ sent: 3, failed: 1, dry_run: 2 })).toEqual({
      attempted: 4,
      failed: 1,
      refused: 0,
      dryRun: 2,
      smsFallback: 0,
    });
    expect(sendOutcomes({ sent: Number.NaN, failed: Number.POSITIVE_INFINITY, refused: -2, dry_run: 1 })).toEqual({
      attempted: 0,
      failed: 0,
      refused: 0,
      dryRun: 1,
      smsFallback: 0,
    });
  });
});
