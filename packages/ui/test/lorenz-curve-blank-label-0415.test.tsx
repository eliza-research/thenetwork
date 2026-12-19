import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { LorenzCurve } from "../src/components/console/LorenzCurve.tsx";

describe("LorenzCurve", () => {
  test("a blank label still names the curve", () => {
    expect(renderToStaticMarkup(<LorenzCurve points={[0.2, 1]} label="   " />)).toContain('aria-label="Lorenz curve of proposal exposure"');
    expect(renderToStaticMarkup(<LorenzCurve points={[0.2, 1]} label="Exposure" aria-label="  " />)).toContain('aria-label="Exposure"');
  });
  test("a real label still names the curve", () => {
    expect(renderToStaticMarkup(<LorenzCurve points={[0.2, 1]} label="Exposure" />)).toContain('aria-label="Exposure"');
  });
});
