import { describe, expect, test } from "vitest";
import { manifestCountSummary, type Manifest } from "./lib.ts";

const manifest = (rowCounts: Record<string, number>, additionalRowCounts?: Record<string, number>): Manifest =>
  ({ version: 1, createdAt: "", database: "", serverVersion: "", pgDump: "", rowCounts, additionalRowCounts, files: { dump: "db.dump" } });

describe("manifestCountSummary", () => {
  test("a fractional, negative or non-finite count does not poison the row total", () => {
    expect(manifestCountSummary(manifest({ "network.members": 10, "network.edges": 2.9 }))).toEqual({ tables: 2, rows: 12 });
    expect(manifestCountSummary(manifest({ "network.members": -5 }, { "analytics.events": Number.POSITIVE_INFINITY })))
      .toEqual({ tables: 2, rows: 0 });
  });

  test("whole counts still sum across both count maps", () => {
    expect(manifestCountSummary(manifest({ a: 3, b: 0 }, { c: 4 }))).toEqual({ tables: 3, rows: 7 });
  });
});
