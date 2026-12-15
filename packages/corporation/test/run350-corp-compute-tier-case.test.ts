import { describe, expect, test } from "vitest";
import { toWireComputeTier } from "../src/compute-pool.ts";

describe("corp-compute-tier-case", () => {
  test("corp-compute-tier-case", () => {
    expect(toWireComputeTier("webgpu" as never)).toBe("webgpu");
    expect(toWireComputeTier("CloudGPU")).toBe("cloud_gpu_fiat");
    expect(toWireComputeTier("cloudgpu" as never)).toBe("cloud_gpu_fiat");
  });
});
