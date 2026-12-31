import { describe, expect, test } from "vitest";
import { manifestCountSummary, type Manifest } from "./lib.ts";

const manifest = (rowCounts: Record<string, number>, additionalRowCounts?: Record<string, number>) =>
  ({ rowCounts, additionalRowCounts }) as unknown as Manifest;

describe("manifestCountSummary", () => {
  test("a table in both count maps is counted once, at its primary count", () => {
    expect(manifestCountSummary(manifest(
      { "network.members": 10, "public.events": 3 },
      { "network.members": 99, "analytics.runs": 2 },
    ))).toEqual({ tables: 3, rows: 15 });
  });

  test("disjoint maps still add up", () => {
    expect(manifestCountSummary(manifest({ "network.members": 10 }, { "analytics.runs": 2 })))
      .toEqual({ tables: 2, rows: 12 });
    expect(manifestCountSummary(manifest({ "network.members": 10 })))
      .toEqual({ tables: 1, rows: 10 });
  });
});
