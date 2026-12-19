import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { LorenzCurve } from "../src/components/console/LorenzCurve.tsx";

describe("LorenzCurve", () => {
  test("a non-finite point reads as zero share, not NaN coordinates", () => {
    const html = renderToStaticMarkup(<LorenzCurve points={[0.2, Number.NaN, 1]} />);
    expect(html).not.toContain("NaN");
    expect(html).toContain('points="0,100 33.33333333333333,80 66.66666666666666,100 100,0"');
  });
});
