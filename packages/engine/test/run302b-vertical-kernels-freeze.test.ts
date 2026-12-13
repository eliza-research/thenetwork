import { describe, expect, test } from "vitest";
import { VERTICAL_KERNELS, verticalKernelFor } from "../src/status.ts";

describe("vertical kernels freeze", () => {
  test("the kernels, their weights and edges are frozen", () => {
    expect(Object.isFrozen(VERTICAL_KERNELS)).toBe(true);
    expect(Object.isFrozen(VERTICAL_KERNELS.ntwrk)).toBe(true);
    expect(Object.isFrozen(VERTICAL_KERNELS.ntwrk.D)).toBe(true);
    expect(Object.isFrozen(VERTICAL_KERNELS.ntwrk.A[0])).toBe(true);
    expect(() => (VERTICAL_KERNELS.ntwrk as { warmthFloor: number }).warmthFloor = 99).toThrow();
    expect(verticalKernelFor("ntwrk").warmthFloor).toBe(-0.5);
  });
});
