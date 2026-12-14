import { describe, expect, test } from "vitest";
import { exportScrubbedCsv } from "../src/analytics/engine.ts";

describe("core-analytics-csv-header", () => {
  test("core-analytics-csv-header", () => {
    const csv = exportScrubbedCsv({ groupBy: ["=cmd"], rows: [] } as never);
    expect(csv.split("\n")[0]).toBe("bucket,'=cmd,value,sample_count,suppressed");
  });
});
