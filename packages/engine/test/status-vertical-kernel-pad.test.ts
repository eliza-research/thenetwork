import { describe, expect, it } from "vitest";
import { verticalKernelFor, VERTICAL_KERNELS } from "../src/status.ts";
describe("verticalKernelFor domain spelling", () => {
  it("trims and lower-cases before choosing a kernel", () => {
    expect(verticalKernelFor(" Dating ")).toBe(VERTICAL_KERNELS.dating);
    expect(verticalKernelFor("BUSINESS")).toBe(VERTICAL_KERNELS.business);
    expect(verticalKernelFor(" friendship ")).toBe(VERTICAL_KERNELS.friendship);
  });
});
