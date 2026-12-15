import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/components/console/HeatmapGrid.tsx", import.meta.url), "utf8");

describe("ui-heatmap-duplicate-days-metrics", () => {
  test("ui-heatmap-duplicate-days-metrics", () => {
    expect(source).toContain("shownMetrics");
    expect(source).toContain("shownDays");
    expect(source).toContain("shownDayRows");
  });
});
