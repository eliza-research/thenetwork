import { describe, expect, test } from "vitest";
import { VERTICAL_KERNELS, verticalKernelFor } from "../src/status.ts";

describe("verticalKernelFor letter case", () => {
  test("a capitalised pack or domain names the same kernel", () => {
    expect(verticalKernelFor("Slop")).toBe(VERTICAL_KERNELS.slop);
    expect(verticalKernelFor("DATING")).toBe(VERTICAL_KERNELS.dating);
    expect(verticalKernelFor("Peon")).toBe(VERTICAL_KERNELS.peon);
    expect(verticalKernelFor("FRIENDS")).toBe(VERTICAL_KERNELS.friends);
    expect(verticalKernelFor("ntwrk")).toBe(VERTICAL_KERNELS.ntwrk);
  });
});
