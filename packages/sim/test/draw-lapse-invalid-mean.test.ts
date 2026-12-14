import { describe, expect, test } from "vitest";
import { drawLapse } from "../src/persona.ts";

const half = { next: () => 0.5 } as never;

describe("drawLapse invalid mean lifetimes", () => {
  test("non-finite and non-positive means lapse at the start time", () => {
    expect(drawLapse(half, 1_000_000, Number.NaN)).toBe(1_000_000);
    expect(drawLapse(half, 1_000_000, Number.POSITIVE_INFINITY)).toBe(1_000_000);
    expect(drawLapse(half, 1_000_000, -3)).toBe(1_000_000);
    expect(drawLapse(half, 1_000_000, 0)).toBe(1_000_000);
  });
  test("a valid mean still draws a future lapse", () => {
    expect(drawLapse(half, 1_000_000, 10)).toBeGreaterThan(1_000_000);
    expect(Number.isFinite(drawLapse(half, 1_000_000, 10))).toBe(true);
  });
});
