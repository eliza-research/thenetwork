import { describe, expect, test } from "vitest";
import { standingFromFacets } from "../src/attention.ts";

describe("standingFromFacets padded tags", () => {
  test("a padded availability tag still names its window", () => {
    const out = standingFromFacets(
      [{ kind: "availability_pattern", tags: [" evening : Tue "] }],
      1_000,
    );
    expect(out).toEqual([{ byDay: [2], startHour: 17, endHour: 22, source: "conversation", statedAt: 1_000, inferred: false }]);
  });
  test("a plain tag still parses", () => {
    const out = standingFromFacets([{ kind: "availability_pattern", tags: ["evening:Tue"] }], 1_000);
    expect(out.length).toBe(1);
    expect(out[0]?.startHour).toBe(17);
  });
});
