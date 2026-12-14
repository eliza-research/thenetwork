import { describe, expect, test } from "vitest";
import { toWireComputeTier } from "../src/compute-pool.ts";

describe("corp-compute-tier-unknown", () => {
  test("corp-compute-tier-unknown", () => {
    expect(() => toWireComputeTier("QuantumGPU" as never)).toThrow(/unknown compute tier/);
    expect(toWireComputeTier("WebGPU")).toBe("webgpu"); expect(toWireComputeTier("ConsumerOAuthPool")).toBe("consumer_oauth_pool");
  });
});
