import { describe, expect, test } from "vitest";
import { exportScrubbedCsv } from "../src/analytics/engine.ts";

describe("core-analytics-csv-header-formula", () => {
  test("core-analytics-csv-header-formula", () => {
    const csv = exportScrubbedCsv({ groupBy: ["=cmd"], rows: [{ bucket: "2026-01-01", dimensions: { "=cmd": "x" }, value: 9, sampleCount: 9, suppressed: false }] } as never); expect(csv.split("\n")[0]).toContain("'=cmd"); expect(csv.split("\n")[0]).not.toMatch(/(^|,)=cmd(,|$)/);
    const calm = exportScrubbedCsv({ groupBy: ["city"], rows: [] } as never); expect(calm).toBe("bucket,city,value,sample_count,suppressed");
  });
});
