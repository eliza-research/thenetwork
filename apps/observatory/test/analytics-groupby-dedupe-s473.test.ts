import { describe, expect, test } from "vitest";
import { normalizeSliceQuery } from "../src/analytics.ts";

describe("normalizeSliceQuery groupBy", () => {
  test("a repeated dimension does not crowd out the second dimension", () => {
    const r = normalizeSliceQuery({ groupBy: ["city", "city", "channel"] }, "ntwrk" as never);
    expect(r.ok && r.query.groupBy).toEqual(["city", "channel"]);
  });
  test("distinct dimensions are kept in order, capped at two", () => {
    const r = normalizeSliceQuery({ groupBy: ["channel", "city", "ageBand"] }, "ntwrk" as never);
    expect(r.ok && r.query.groupBy).toEqual(["channel", "city"]);
  });
}  test("a padded array dimension reads like the trimmed string form", () => {
    const r = normalizeSliceQuery({ groupBy: [" city ", "channel"] }, "ntwrk" as never);
    expect(r.ok && r.query.groupBy).toEqual(["city", "channel"]);
  });
});
