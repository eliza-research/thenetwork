import { expect, test } from "vitest";
import { normalizeSliceQuery } from "../src/analytics.ts";

test("a slice window keeps only positive epoch bounds, like the URL filter", () => {
  const bad = normalizeSliceQuery({ filter: { fromMs: -5, toMs: 0 } }, "ntwrk" as never);
  expect(bad.ok && [bad.query.filter?.fromMs, bad.query.filter?.toMs]).toEqual([undefined, undefined]);
  const good = normalizeSliceQuery({ filter: { fromMs: 1000, toMs: 2000 } }, "ntwrk" as never);
  expect(good.ok && [good.query.filter?.fromMs, good.query.filter?.toMs]).toEqual([1000, 2000]);
});
