import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { FunnelChart } from "../src/components/console/FunnelChart.tsx";

describe("FunnelChart non-finite counts", () => {
  test("a NaN first count does not poison the finite stages after it", () => {
    const html = renderToStaticMarkup(<FunnelChart steps={[{ key: "a", label: "Seen", count: Number.NaN }, { key: "b", label: "Joined", count: 50 }]} />);
    expect(html).not.toContain("NaN");
    expect(html).toContain("100%");
  });
  test("an infinite comparison count reads as zero", () => {
    const html = renderToStaticMarkup(<FunnelChart steps={[{ key: "a", label: "Seen", count: 100, comparisonCount: Number.POSITIVE_INFINITY }, { key: "b", label: "Joined", count: 50, comparisonCount: 25 }]} />);
    expect(html).not.toContain("Infinity");
    expect(html).not.toContain("NaN");
  });
});
