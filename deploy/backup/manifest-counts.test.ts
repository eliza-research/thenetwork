import { describe, expect, it } from "vitest";
import { manifestCountSummary, type Manifest } from "./lib.ts";
describe("manifestCountSummary counts", () => {
  it("ignores a non-finite, negative or fractional count in the total", () => {
    const manifest = { rowCounts: { "a.t": 10, "b.t": Number.NaN, "c.t": -4, "d.t": 2.5 }, additionalRowCounts: { "e.t": 5 } } as unknown as Manifest;
    expect(manifestCountSummary(manifest)).toEqual({ tables: 5, rows: 15 });
  });
});
