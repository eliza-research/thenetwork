import { describe, expect, test } from "vitest";
import { normalizeSliceQuery } from "../src/analytics.ts";

describe("normalizeSliceQuery", () => {
  test("the same group-by dimension listed twice is grouped once, keeping the second slot free", () => {
    const result = normalizeSliceQuery({ metric: "verified_signups", groupBy: ["city", "city", "channel"] }, "ntwrk");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.query.groupBy).toEqual(["city", "channel"]);
  });

  test("distinct dimensions are kept in order", () => {
    const result = normalizeSliceQuery({ metric: "verified_signups", groupBy: ["channel", "city"] }, "ntwrk");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.query.groupBy).toEqual(["channel", "city"]);
  });
});
