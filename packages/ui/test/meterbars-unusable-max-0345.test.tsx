import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { MeterBars } from "../src/components/console/MeterBars.tsx";

const rows = [
  { key: "a", label: "A", value: 5 },
  { key: "b", label: "B", value: 10 },
];

describe("MeterBars", () => {
  test("an unusable max falls back to the largest bar", () => {
    for (const max of [0, -4, Number.NaN, Number.POSITIVE_INFINITY]) {
      const html = renderToStaticMarkup(<MeterBars rows={rows} max={max} />);
      expect(html).toContain("scaleX(0.5)");
      expect(html).toContain("scaleX(1)");
      expect(html).not.toContain("NaN");
    }
  });

  test("a real max still sets the full bar", () => {
    const html = renderToStaticMarkup(<MeterBars rows={rows} max={20} />);
    expect(html).toContain("scaleX(0.25)");
    expect(html).toContain("scaleX(0.5)");
  });
});
