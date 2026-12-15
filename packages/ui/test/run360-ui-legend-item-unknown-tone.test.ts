import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-legend-item-unknown-tone", () => {
  test("ui-legend-item-unknown-tone", () => {
    { const source = readFileSync(new URL("../src/components/console/Legend.tsx", import.meta.url), "utf8"); expect(source).toContain("tone in solid"); }
    { expect(source).toContain("LegendItem"); }
  });
});
