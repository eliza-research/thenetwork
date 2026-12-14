import { describe, expect, test } from "vitest";
import { compareCounts } from "./lib.ts";

describe("restore count comparison", () => {
  test("impossible counts that agree on both sides are still mismatches", () => {
    const bad = { "a.t": -1, "b.t": 1.5, "c.t": Number.NaN, "d.t": Number.POSITIVE_INFINITY };
    expect(compareCounts(bad, { ...bad }).map(m => m.table)).toEqual(["a.t", "b.t", "c.t", "d.t"]);
  });
  test("ordinary equal counts match and differing counts still report", () => {
    expect(compareCounts({ "a.t": 0, "b.t": 42 }, { "a.t": 0, "b.t": 42 })).toEqual([]);
    expect(compareCounts({ "a.t": 3 }, { "a.t": 4 })).toEqual([{ table: "a.t", want: 3, got: 4 }]);
    expect(compareCounts({ "a.t": 3 }, {})).toEqual([{ table: "a.t", want: 3, got: null }]);
  });
});
