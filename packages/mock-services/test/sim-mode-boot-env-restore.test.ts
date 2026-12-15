import { describe, expect, test } from "vitest";
import { bootSimulationMode } from "../src/sim-mode.ts";

describe("bootSimulationMode failure cleanup", () => {
  test("a boot that fails after applyProcessEnv restores process.env", async () => {
    const originalFetch = globalThis.fetch;
    const originalSimulationMode = process.env.SIMULATION_MODE;
    const originalS3Endpoint = process.env.S3_ENDPOINT;
    process.env.SIMULATION_MODE = "original";
    delete process.env.S3_ENDPOINT;
    // Installing the twin fetch assigns globalThis.fetch; make that assignment
    // throw after the simulation env has been applied to process.env.
    Object.defineProperty(globalThis, "fetch", {
      value: originalFetch,
      writable: false,
      configurable: true,
    });
    try {
      await expect(
        bootSimulationMode({
          applyProcessEnv: true,
          installGlobalFetch: true,
          rootListeners: false,
        }),
      ).rejects.toThrow();
      expect(process.env.SIMULATION_MODE).toBe("original");
      expect(process.env.S3_ENDPOINT).toBeUndefined();
    } finally {
      Object.defineProperty(globalThis, "fetch", {
        value: originalFetch,
        writable: true,
        configurable: true,
      });
      if (originalSimulationMode === undefined) delete process.env.SIMULATION_MODE;
      else process.env.SIMULATION_MODE = originalSimulationMode;
      if (originalS3Endpoint === undefined) delete process.env.S3_ENDPOINT;
      else process.env.S3_ENDPOINT = originalS3Endpoint;
    }
  });
});
