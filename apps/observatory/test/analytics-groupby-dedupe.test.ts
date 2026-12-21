import { describe, expect, test } from "vitest";
import { normalizeSliceQuery } from "../src/analytics.ts";

describe("analytics groupBy dedupe", () => {
  test("a repeated dimension does not spend both group-by slots", () => {
    const q = normalizeSliceQuery({ groupBy: ["city", "city", "channel"] }, "ntwrk" as never);
    expect(q.ok && q.query.groupBy).toEqual(["city", "channel"]);
  });
  test("distinct dimensions keep first-seen order", () => {
    const q = normalizeSliceQuery({ groupBy: ["channel", "city", "channel"] }, "ntwrk" as never);
    expect(q.ok && q.query.groupBy).toEqual(["channel", "city"]);
  });
});
