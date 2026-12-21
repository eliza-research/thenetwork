import { describe, expect, test } from "vitest";
import { finiteCaptureSeed } from "../src/engineCapture.ts";

describe("captured engine seed", () => {
  test("a finite numeric seed passes through", () => {
    expect(finiteCaptureSeed(42)).toBe(42);
    expect(finiteCaptureSeed(0)).toBe(0);
  });
  test("a non-finite or absent seed reads as the default", () => {
    expect(finiteCaptureSeed(Number.NaN)).toBe(1);
    expect(finiteCaptureSeed(Number.POSITIVE_INFINITY)).toBe(1);
    expect(finiteCaptureSeed(Number.NEGATIVE_INFINITY)).toBe(1);
    expect(finiteCaptureSeed(undefined)).toBe(1);
  });
});
