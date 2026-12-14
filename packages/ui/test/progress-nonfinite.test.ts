import { describe, expect, test } from "vitest";
import type { ReactElement } from "react";
import { Progress } from "../src/components/Progress.tsx";

const shown = (props: Parameters<typeof Progress>[0]) => {
  const root = Progress(props) as ReactElement<{ value: number | null; max: number; children: ReactElement<{ style?: { transform: string } }> }>;
  return { value: root.props.value, max: root.props.max, transform: root.props.children.props.style?.transform };
};

describe("Progress non-finite amounts", () => {
  test("shows a non-finite amount as unknown and a non-finite max as the default", () => {
    expect(shown({ value: Number.NaN })).toEqual({ value: null, max: 100, transform: undefined });
    expect(shown({ value: Number.POSITIVE_INFINITY })).toEqual({ value: null, max: 100, transform: undefined });
    expect(shown({ value: Number.NEGATIVE_INFINITY })).toEqual({ value: null, max: 100, transform: undefined });
    expect(shown({ value: 25, max: Number.NaN })).toEqual({ value: 25, max: 100, transform: "scaleX(0.25)" });
    expect(shown({ value: 25, max: 0 })).toEqual({ value: 25, max: 100, transform: "scaleX(0.25)" });
    expect(shown({ value: 2, max: 3 }).transform).toBe(`scaleX(${2 / 3})`);
    expect(shown({ value: 150 })).toEqual({ value: 100, max: 100, transform: "scaleX(1)" });
    expect(shown({ value: -5 })).toEqual({ value: 0, max: 100, transform: "scaleX(0)" });
    expect(shown({})).toEqual({ value: null, max: 100, transform: undefined });
  });
});
