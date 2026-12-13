import { describe, expect, test } from "vitest";
import { standingEvidenceKey, standingKey } from "../src/match/standing.ts";
describe("standing key trimming", () => {
  test("padded member and source ids key the same as clean ids", () => {
    const row = { memberId: "m1", lane: "Friend", side: "Peers" } as never;
    expect(standingKey({ ...(row as object), memberId: " m1 " } as never)).toBe(standingKey(row));
    expect(standingEvidenceKey("ntwrk" as never, " m1 " as never, "Friend" as never, "Peers" as never, " src1 "))
      .toBe(standingEvidenceKey("ntwrk" as never, "m1" as never, "Friend" as never, "Peers" as never, "src1"));
    expect(standingKey({ ...(row as object), memberId: "m2" } as never)).not.toBe(standingKey(row));
  });
});
