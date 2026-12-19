import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Progress } from "../src/components/Progress.tsx";

describe("Progress", () => {
  test("a max that is not positive and finite falls back to 100", () => {
    for (const max of [0, -5, NaN, Infinity]) {
      const html = renderToStaticMarkup(<Progress aria-label="Upload" value={50} max={max} />);
      expect(html).toContain("scaleX(0.5)");
      expect(html).not.toContain("NaN");
    }
  });

  test("an ordinary max still scales against itself", () => {
    const html = renderToStaticMarkup(<Progress aria-label="Upload" value={1} max={4} />);
    expect(html).toContain("scaleX(0.25)");
  });
});
