import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { MeterBars } from "../src/components/console/MeterBars.tsx";

const rows = [
  { key: "a", label: "Alpha", value: 5 },
  { key: "b", label: "Beta", value: 2.5 },
];

describe("MeterBars max", () => {
  test("a max that is not positive and finite falls back to the largest value", () => {
    for (const max of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      const html = renderToStaticMarkup(<MeterBars rows={rows} max={max} />);
      expect(html).toContain("scaleX(1)");
      expect(html).toContain("scaleX(0.5)");
      expect(html).not.toContain("NaN");
    }
  });

  test("a positive max still sizes the bars", () => {
    const html = renderToStaticMarkup(<MeterBars rows={rows} max={10} />);
    expect(html).toContain("scaleX(0.5)");
    expect(html).toContain("scaleX(0.25)");
  });
});
