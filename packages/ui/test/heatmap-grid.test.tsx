import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HeatmapGrid } from "../src/components/console/HeatmapGrid.tsx";

const grid = (values: number[][]) =>
  renderToStaticMarkup(<HeatmapGrid metrics={[{ key: "activity", label: "Activity", values }]} />);

describe("HeatmapGrid non-finite cells", () => {
  it("draws a NaN cell as zero, not as the hottest cell", () => {
    const html = grid([[Number.NaN, 10]]);
    expect(html).toContain('aria-label="Mon 00:00: 0"');
    expect(html).not.toContain("NaN");
    expect(html).toContain('aria-label="Mon 01:00: 10"');
  });

  it("does not let an Infinity cell become the peak and mute every real cell", () => {
    const html = grid([[Number.POSITIVE_INFINITY, 10, 5]]);
    expect(html).toContain('aria-label="Mon 00:00: 0"');
    expect(html).not.toContain("∞");
    expect(html).toContain('aria-label="Mon 01:00: 10"');
  });
});
