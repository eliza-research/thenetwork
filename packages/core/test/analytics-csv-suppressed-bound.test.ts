import { describe, expect, test } from "vitest";
import { exportScrubbedCsv, type SliceResult } from "../src/analytics/engine.ts";

function result(kFloor: number): SliceResult {
  return {
    metric: "matches",
    groupBy: ["city"],
    rows: [
      {
        bucket: "2026-12-01",
        dimensions: { city: "nyc" },
        value: 3,
        sampleCount: 3,
        distinctMembers: 3,
        suppressed: true,
      },
    ],
    totalDistinctMembers: 3,
    kFloor,
  } as SliceResult;
}

describe("analytics CSV suppressed bound", () => {
  test("labels suppressed cells with a raised k floor", () => {
    const csv = exportScrubbedCsv(result(10));
    expect(csv).toContain("<10");
    expect(csv).not.toContain("<5");
  });

  test("labels suppressed cells with the default floor", () => {
    expect(exportScrubbedCsv(result(5))).toContain("<5");
  });

  test("a k floor below the minimum still labels the effective bound", () => {
    expect(exportScrubbedCsv(result(3))).toContain("<5");
  });
});
