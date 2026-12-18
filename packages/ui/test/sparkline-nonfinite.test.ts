import { describe, expect, test } from "vitest";
import { Sparkline } from "../src/components/console/Sparkline.tsx";

type El = { type?: unknown; props?: { points?: string; children?: unknown } };

const find = (node: unknown, type: string): El | undefined => {
  if (!node || typeof node !== "object") return undefined;
  const el = node as El;
  if (el.type === type) return el;
  const kids = el.props?.children;
  for (const kid of Array.isArray(kids) ? kids : [kids]) {
    const found = find(kid, type);
    if (found) return found;
  }
  return undefined;
};

const line = (points: number[], target?: number) => find(Sparkline({ points, target }), "polyline")?.props?.points;

describe("Sparkline", () => {
  test("a non-finite sample does not erase the finite samples around it", () => {
    expect(line([0, Number.NaN, 10])).toBe("0.0,28.0 120.0,4.0");
    expect(line([0, Number.POSITIVE_INFINITY, 10])).toBe("0.0,28.0 120.0,4.0");
    expect(line([0, Number.NEGATIVE_INFINITY, 10])).toBe("0.0,28.0 120.0,4.0");
  });

  test("a non-finite target draws no target rule and does not poison the scale", () => {
    const el = Sparkline({ points: [0, 10], target: Number.NaN });
    expect(find(el, "polyline")?.props?.points).toBe("0.0,28.0 120.0,4.0");
    expect(find(el, "line")).toBeUndefined();
  });

  test("all non-finite samples read as no series, like an empty one", () => {
    expect(line([Number.NaN, Number.POSITIVE_INFINITY])).toBeUndefined();
  });

  test("finite samples keep their coordinates", () => {
    expect(line([0, 5, 10])).toBe("0.0,28.0 60.0,16.0 120.0,4.0");
  });
});
