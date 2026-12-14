import { describe, expect, test } from "vitest";
import { Sparkline } from "../src/components/console/Sparkline.tsx";

describe("ui-sparkline-nonfinite-points", () => {
  test("ui-sparkline-nonfinite-points", () => {
    const out = JSON.stringify(Sparkline({ points: [1, Number.NaN, 3], target: Number.POSITIVE_INFINITY })); expect(out).not.toContain("NaN"); expect(out).not.toContain("Infinity");
    { const out = JSON.stringify(Sparkline({ points: [1, 2, 3] })); expect(out).toContain("polyline"); }
  });
});
