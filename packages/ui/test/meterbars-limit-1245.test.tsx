import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { MeterBars } from "../src/components/console/MeterBars.tsx";

const rows = [
  { key: "a", label: "Alpha", value: 3 },
  { key: "b", label: "Beta", value: 2 },
  { key: "c", label: "Gamma", value: 1 },
];

describe("MeterBars", () => {
  test("a negative limit shows no bars, not all but the last", () => {
    const html = renderToStaticMarkup(<MeterBars rows={rows} limit={-1} />);
    expect(html).toContain("Nothing to show.");
    expect(html).not.toContain("Alpha");
  });

  test("a fractional limit floors and a non-finite limit falls back to the default", () => {
    const floored = renderToStaticMarkup(<MeterBars rows={rows} limit={2.9} />);
    expect(floored).toContain("Beta");
    expect(floored).not.toContain("Gamma");
    const fallback = renderToStaticMarkup(<MeterBars rows={rows} limit={NaN} />);
    expect(fallback).toContain("Gamma");
  });

  test("an ordinary limit still caps the ranked bars", () => {
    const html = renderToStaticMarkup(<MeterBars rows={rows} limit={2} />);
    expect(html).toContain("Alpha");
    expect(html).not.toContain("Gamma");
  });
});
