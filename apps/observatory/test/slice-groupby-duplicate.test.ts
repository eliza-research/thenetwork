import { describe, expect, test } from "vitest";
import { normalizeSliceQuery } from "../src/analytics.ts";

describe("normalizeSliceQuery groupBy", () => {
  test("a repeated dimension does not take both group-by slots", () => {
    const norm = normalizeSliceQuery({ metric: "verified_signups", groupBy: ["city", "city", "channel"] }, "ntwrk");
    expect(norm.ok && norm.query.groupBy).toEqual(["city", "channel"]);
  });

  test("distinct dimensions keep their order and the two-dimension cap", () => {
    const norm = normalizeSliceQuery({ metric: "verified_signups", groupBy: ["channel", "city", "ageBand"] }, "ntwrk");
    expect(norm.ok && norm.query.groupBy).toEqual(["channel", "city"]);
  });
});
