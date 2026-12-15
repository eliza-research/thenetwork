import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TimeSeriesChart } from "../src/components/console/TimeSeriesChart.tsx";

describe("TimeSeriesChart values beyond the labels", () => {
  it("does not let a tail value with no bucket set the y scale", () => {
    const html = renderToStaticMarkup(
      <TimeSeriesChart labels={["Mon", "Tue"]} series={[{ id: "s", label: "Series", values: [1, 2, 1000] }]} />,
    );
    expect(html).not.toContain("1,000");
    expect(html).toContain("Mon");
    expect(html).toContain("Tue");
  });

  it("still plots every labelled value", () => {
    const html = renderToStaticMarkup(
      <TimeSeriesChart labels={["Mon", "Tue"]} series={[{ id: "s", label: "Series", values: [1, 1000] }]} />,
    );
    expect(html).toContain("1,000");
  });
});
