import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { MeterBars } from "../src/components/console/MeterBars.tsx";

describe("MeterBars non-finite values", () => {
  test("a NaN row in a fixed-order list does not blank every other bar", () => {
    const html = renderToStaticMarkup(
      <MeterBars ranked={false} rows={[{ key: "a", label: "A", value: 5 }, { key: "b", label: "B", value: Number.NaN }, { key: "c", label: "C", value: 10 }]} />,
    );
    expect(html).toContain("scaleX(0.5)");
    expect(html).toContain("scaleX(0)");
    expect(html).toContain("scaleX(1)");
    expect(html).not.toContain("scaleX(NaN)");
  });

  test("a non-positive max does not flip the bars", () => {
    const html = renderToStaticMarkup(<MeterBars max={-10} rows={[{ key: "a", label: "A", value: 5 }, { key: "b", label: "B", value: 10 }]} />);
    expect(html).toContain("scaleX(0.5)");
    expect(html).not.toContain("scaleX(-");
  });
});
