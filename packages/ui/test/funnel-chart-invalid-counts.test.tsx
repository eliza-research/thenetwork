import { describe, expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { FunnelChart } from "../src/components/console/FunnelChart.tsx";

describe("FunnelChart invalid counts", () => {
  test("non-finite and negative counts render as zero", () => {
    const html = renderToStaticMarkup(
      <FunnelChart
        steps={[
          { key: "a", label: "Entered", count: 10 },
          { key: "b", label: "Probed", count: Number.NaN },
          { key: "c", label: "Revealed", count: -5 },
          { key: "d", label: "Met", count: Number.POSITIVE_INFINITY, comparisonCount: Number.NaN },
        ]}
      />,
    );
    expect(html).not.toContain("NaN");
    expect(html).not.toContain("Infinity");
    expect(html).not.toContain(">-5<");
    expect(html).not.toContain("-50%");
    expect(html).toContain("100%");
    expect(html).toContain("0%");
  });

  test("a non-finite first count does not poison the base", () => {
    const html = renderToStaticMarkup(
      <FunnelChart
        steps={[
          { key: "a", label: "Entered", count: Number.NaN },
          { key: "b", label: "Met", count: 5 },
        ]}
      />,
    );
    expect(html).not.toContain("NaN");
    expect(html).toContain("100%");
  });
});
