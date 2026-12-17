import { describe, expect, test } from "vitest";
import { progressOf } from "../src/components/Progress.tsx";

describe("ui-progress-invalid-max-value", () => {
  test("ui-progress-invalid-max-value", () => {
    expect(progressOf(50, 0)).toEqual({ done: 50, max: 100 }); expect(progressOf(Number.NaN, 100)).toEqual({ done: null, max: 100 }); expect(progressOf(150, -1)).toEqual({ done: 100, max: 100 });
    expect(progressOf(50, 100)).toEqual({ done: 50, max: 100 }); expect(progressOf(null, 100)).toEqual({ done: null, max: 100 });
  });
});
