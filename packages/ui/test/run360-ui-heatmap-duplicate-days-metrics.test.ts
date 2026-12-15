import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-heatmap-duplicate-days-metrics", () => {
  test("ui-heatmap-duplicate-days-metrics", () => {
    { const source = readFileSync(new URL("../src/components/console/HeatmapGrid.tsx", import.meta.url), "utf8"); expect(source).toContain("shownMetrics"); }
    { expect(source).toContain("shownDays"); }
  });
});
