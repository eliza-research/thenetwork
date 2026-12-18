import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { LorenzCurve } from "../src/components/console/LorenzCurve.tsx";

describe("LorenzCurve missing shares", () => {
  test("a NaN share holds the previous cumulative share instead of breaking the polyline", () => {
    const html = renderToStaticMarkup(<LorenzCurve points={[0.1, Number.NaN, 1]} />);
    expect(html).not.toContain("NaN");
    expect(html).toContain('points="0,100 33.33333333333333,90 66.66666666666666,90 100,0"');
  });

  test("a NaN first share starts at zero", () => {
    const html = renderToStaticMarkup(<LorenzCurve points={[Number.NaN, 1]} />);
    expect(html).not.toContain("NaN");
    expect(html).toContain('points="0,100 50,100 100,0"');
  });
});
