import { describe, expect, test } from "vitest";
import { LorenzCurve } from "../src/components/console/LorenzCurve.tsx";

const polylinePoints = (points: number[]): string => {
  const el = LorenzCurve({ points }) as unknown as {
    props: { children: { props: { points: string } }[] };
  };
  return el.props.children[2]!.props.points;
};

describe("LorenzCurve", () => {
  test("a NaN share does not put a NaN coordinate in the polyline", () => {
    const line = polylinePoints([0.1, Number.NaN, 1]);
    expect(line).not.toContain("NaN");
    expect(line.split(" ")).toHaveLength(4);
  });

  test("finite shares keep their coordinates", () => {
    expect(polylinePoints([0.5, 1])).toBe("0,100 50,50 100,0");
  });
});
