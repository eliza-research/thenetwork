import { describe, expect, test } from "vitest";
import { LegendItem } from "../src/components/console/Legend.tsx";

describe("ui-legend-count-invalid", () => {
  test("ui-legend-count-invalid", () => {
    expect(JSON.stringify(LegendItem({ label: "Venues", checked: true, onCheckedChange: () => {}, count: Number.NaN }))).not.toContain("NaN"); expect(JSON.stringify(LegendItem({ label: "Venues", checked: true, onCheckedChange: () => {}, count: -3 }))).not.toContain("-3");
    expect(JSON.stringify(LegendItem({ label: "Venues", checked: true, onCheckedChange: () => {}, count: 12 }))).toContain("12"); expect(JSON.stringify(LegendItem({ label: "Venues", checked: true, onCheckedChange: () => {}, count: 12.9 }))).not.toContain("12"); expect(JSON.stringify(LegendItem({ label: "Venues", checked: true, onCheckedChange: () => {}, count: 0.5 }))).not.toContain("0.5");
  });
});
