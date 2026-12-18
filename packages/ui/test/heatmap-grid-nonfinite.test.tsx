import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { HeatmapGrid } from "../src/components/console/HeatmapGrid.tsx";

const matrix = (first: number[]) => Array.from({ length: 7 }, (_, day) => (day === 0 ? first : Array(24).fill(0)));

describe("HeatmapGrid non-finite cells", () => {
  test("a NaN cell reads as zero, not as the hottest cell", () => {
    const row = Array(24).fill(0); row[0] = Number.NaN; row[1] = 10;
    const html = renderToStaticMarkup(<HeatmapGrid metrics={[{ key: "m", label: "Activity", values: matrix(row) }]} />);
    expect(html).not.toContain("NaN");
    expect(html).toContain('aria-label="Mon 00:00: 0"');
    expect(html).toContain('aria-label="Mon 01:00: 10"');
  });
  test("an infinite cell does not flatten every finite cell to the lowest tone", () => {
    const row = Array(24).fill(0); row[0] = Number.POSITIVE_INFINITY; row[1] = 10;
    const html = renderToStaticMarkup(<HeatmapGrid metrics={[{ key: "m", label: "Activity", values: matrix(row) }]} />);
    expect(html).not.toContain("Infinity");
    expect(html).toContain('aria-label="Mon 01:00: 10"');
  });
});
