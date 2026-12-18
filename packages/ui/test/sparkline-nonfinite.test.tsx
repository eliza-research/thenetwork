import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Sparkline } from "../src/components/console/Sparkline.tsx";

describe("Sparkline non-finite samples", () => {
  test("a NaN sample does not poison the finite samples around it", () => {
    const html = renderToStaticMarkup(<Sparkline points={[1, Number.NaN, 3]} />);
    expect(html).not.toContain("NaN");
    expect(html).toContain('points="0.0,28.0 120.0,4.0"');
  });

  test("a non-finite target draws no target line and does not flatten the series", () => {
    const html = renderToStaticMarkup(<Sparkline points={[1, 2]} target={Number.POSITIVE_INFINITY} />);
    expect(html).not.toContain("Infinity");
    expect(html).not.toContain("NaN");
    expect(html).toContain('points="0.0,28.0 120.0,4.0"');
  });

  test("all non-finite samples render the empty baseline", () => {
    const html = renderToStaticMarkup(<Sparkline points={[Number.NaN, Number.POSITIVE_INFINITY]} />);
    expect(html).not.toContain("NaN");
    expect(html).not.toContain("Infinity");
    expect(html).not.toContain("<polyline");
  });
});
