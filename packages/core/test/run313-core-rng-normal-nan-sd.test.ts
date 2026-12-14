import { describe, expect, test } from "vitest";
import { Rng } from "../src/rng.ts";

describe("core-rng-normal-nan-sd", () => {
  test("core-rng-normal-nan-sd", () => {
    expect(new Rng(1).normal(10, NaN)).toBe(10);
    expect(new Rng(1).normal(10, 0)).toBe(10);
    expect(Number.isFinite(new Rng(1).normal(0, 1))).toBe(true);
  });
});
