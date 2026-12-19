import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { MeterBars } from "../src/components/console/MeterBars.tsx";

const rows = [
  { key: "a", label: "Alpha", value: 5 },
  { key: "b", label: "Beta", value: 4 },
  { key: "c", label: "Gamma", value: 3 },
];

describe("MeterBars limit", () => {
  test("a negative limit keeps no bars instead of slicing from the end", () => {
    const html = renderToStaticMarkup(<MeterBars rows={rows} limit={-1} />);
    expect(html).toContain("Nothing to show.");
    expect(html).not.toContain("Alpha");
  });

  test("a fractional limit keeps whole bars only", () => {
    const html = renderToStaticMarkup(<MeterBars rows={rows} limit={1.9} />);
    expect(html).toContain("Alpha");
    expect(html).not.toContain("Beta");
  });

  test("a non-finite limit keeps no bars", () => {
    expect(renderToStaticMarkup(<MeterBars rows={rows} limit={Number.NaN} />)).toContain("Nothing to show.");
    expect(renderToStaticMarkup(<MeterBars rows={rows} limit={Number.POSITIVE_INFINITY} />)).toContain("Nothing to show.");
  });
});
