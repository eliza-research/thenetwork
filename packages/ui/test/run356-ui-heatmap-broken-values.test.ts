import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-heatmap-broken-values", () => {
  test("ui-heatmap-broken-values", () => {
    { const source = readFileSync(new URL("../src/components/console/HeatmapGrid.tsx", import.meta.url), "utf8"); expect(source).toContain("const clean = (v: number | undefined)"); }
    { expect(source).toContain("Day by hour activity heatmap"); }
  });
});
