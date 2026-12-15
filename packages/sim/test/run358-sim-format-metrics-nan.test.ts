import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("sim-format-metrics-nan", () => {
  test("sim-format-metrics-nan", () => {
    { const source = readFileSync(new URL("../src/judge/metrics.ts", import.meta.url), "utf8"); expect(source).toContain("Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : \"n/a\""); }
    { expect(source).toContain("formatMetrics"); }
  });
});
