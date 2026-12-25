import { describe, expect, test } from "vitest";
import { exportScrubbedCsv } from "../src/analytics/engine.ts";
import type { SliceResult } from "../src/analytics/types.ts";

describe("exportScrubbedCsv header row", () => {
  test("a dimension name cannot break the header row or inject a formula", () => {
    const result = {
      metric: "proposals", granularity: "day",
      groupBy: ["=cmd,evil"], rows: [], kFloor: 5,
    } as unknown as SliceResult;
    expect(exportScrubbedCsv(result)).toBe(`bucket,"'=cmd,evil",value,sample_count,suppressed`);
  });
  test("ordinary headers are unchanged", () => {
    const result = {
      metric: "proposals", granularity: "day",
      groupBy: ["city"], rows: [], kFloor: 5,
    } as unknown as SliceResult;
    expect(exportScrubbedCsv(result)).toBe("bucket,city,value,sample_count,suppressed");
  });
});
