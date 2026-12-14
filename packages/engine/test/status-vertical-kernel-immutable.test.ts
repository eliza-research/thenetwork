import { describe, expect, it } from "vitest";
import { VERTICAL_KERNELS, verticalKernelFor } from "../src/status.ts";

describe("vertical status kernels", () => {
  it("cannot be rewritten through a returned kernel or the kernel table", () => {
    const dating = verticalKernelFor("dating");
    expect(() => { (dating.D as number[])[0] = 99; }).toThrow(TypeError);
    expect(() => { (dating.parityWeights as number[])[0] = 99; }).toThrow(TypeError);
    expect(() => { (dating as { gapFree: number }).gapFree = 99; }).toThrow(TypeError);
    const business = verticalKernelFor("business");
    expect(() => { (business.A[0] as { weight: number }).weight = 99; }).toThrow(TypeError);
    expect(() => { (VERTICAL_KERNELS as Record<string, unknown>).dating = business; }).toThrow(TypeError);
    expect(verticalKernelFor("slop").D[0]).toBe(0.18);
    expect(verticalKernelFor("dating").parityWeights[0]).toBe(0.65);
    expect(verticalKernelFor("dating").gapFree).toBe(0.35);
    expect(verticalKernelFor("peon").A[0]?.weight).toBe(0.16);
    expect(VERTICAL_KERNELS.dating.appId).toBe("slop");
  });

  it("still returns each vertical kernel", () => {
    expect(verticalKernelFor("dating").appId).toBe("slop");
    expect(verticalKernelFor("friendship").appId).toBe("friends");
    expect(verticalKernelFor("business").appId).toBe("peon");
    expect(verticalKernelFor("unknown").appId).toBe("ntwrk");
  });
});
