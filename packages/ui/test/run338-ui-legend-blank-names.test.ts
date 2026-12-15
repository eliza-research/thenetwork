import { describe, expect, test } from "vitest";
import { Legend, LegendItem } from "../src/components/console/Legend.tsx";

describe("ui-legend-blank-names", () => {
  test("ui-legend-blank-names", () => {
    expect(JSON.stringify(Legend({ open: true, onOpenChange: () => {}, title: "  ", children: "x" }))).toContain("Layers"); expect(JSON.stringify(LegendItem({ label: " ", checked: true, onCheckedChange: () => {} }))).toContain("Layer");
    expect(JSON.stringify(LegendItem({ label: "Venues", checked: true, onCheckedChange: () => {} }))).toContain("Venues");
  });
});
