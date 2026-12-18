import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Progress } from "../src/components/Progress.tsx";

describe("Progress non-finite values", () => {
  test("a NaN value is indeterminate, not a NaN transform", () => {
    const html = renderToStaticMarkup(<Progress value={Number.NaN} aria-label="Loading" />);
    expect(html).not.toContain("NaN");
    expect(html).toContain("animate-pulse");
  });
  test("a zero or negative max falls back instead of dividing by it", () => {
    for (const max of [0, -10, Number.POSITIVE_INFINITY]) {
      const html = renderToStaticMarkup(<Progress value={50} max={max} aria-label="Loading" />);
      expect(html).not.toContain("NaN");
      expect(html).toContain("scaleX(0.5)");
    }
  });
  test("an infinite value still shows as the nearest end", () => {
    const html = renderToStaticMarkup(<Progress value={Number.POSITIVE_INFINITY} aria-label="Loading" />);
    expect(html).toContain("scaleX(1)");
  });
});
