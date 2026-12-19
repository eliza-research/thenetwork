import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Sparkline } from "../src/components/console/Sparkline.tsx";

describe("Sparkline", () => {
  test("a blank label still names the trend", () => {
    expect(renderToStaticMarkup(<Sparkline points={[1, 2]} label="   " />)).toContain('aria-label="Trend sparkline"');
    expect(renderToStaticMarkup(<Sparkline points={[1, 2]} label="Sales" aria-label="  " />)).toContain('aria-label="Sales"');
  });

  test("a real label still names the trend", () => {
    expect(renderToStaticMarkup(<Sparkline points={[1, 2]} label="Sales" />)).toContain('aria-label="Sales"');
  });
});
