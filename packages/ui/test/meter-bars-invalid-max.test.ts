import { describe, expect, test } from "vitest";
import { MeterBars, type MeterRow } from "../src/components/console/MeterBars.tsx";

const transforms = (node: unknown, out: string[] = []): string[] => {
  if (!node || typeof node !== "object") return out;
  const el = node as { props?: { style?: { transform?: string }; children?: unknown } };
  if (el.props?.style?.transform) out.push(el.props.style.transform);
  const kids = el.props?.children;
  for (const kid of Array.isArray(kids) ? kids : [kids]) transforms(kid, out);
  return out;
};

const rows: MeterRow[] = [
  { key: "b", label: "B", value: 10 },
  { key: "a", label: "A", value: 5 },
];

describe("MeterBars", () => {
  test("a non-positive or non-finite max falls back to the largest bar", () => {
    for (const max of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(transforms(MeterBars({ rows, max })), String(max)).toEqual(["scaleX(1)", "scaleX(0.5)"]);
    }
  });

  test("a NaN row draws an empty bar, not an invalid transform", () => {
    const shown = transforms(MeterBars({ rows: [{ key: "n", label: "N", value: Number.NaN }, { key: "b", label: "B", value: 10 }], ranked: false }));
    expect(shown).toEqual(["scaleX(0)", "scaleX(1)"]);
  });

  test("a finite positive max keeps its shares", () => {
    expect(transforms(MeterBars({ rows, max: 20 }))).toEqual(["scaleX(0.5)", "scaleX(0.25)"]);
  });
});
