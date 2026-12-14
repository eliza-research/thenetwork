import { describe, expect, test } from "vitest";
import { sampleLaplace } from "../src/model-flywheel.ts";

describe("corp-laplace-invalid-scale-rng", () => {
  test("corp-laplace-invalid-scale-rng", () => {
    expect(() => sampleLaplace({ next: () => 0.5 } as never, Number.NaN)).toThrow();
    expect(() => sampleLaplace({ next: () => 2 } as never, 1)).toThrow();
    expect(sampleLaplace({ next: () => 0.5 } as never, 1)).toBeCloseTo(0);
  });
});
