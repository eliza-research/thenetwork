import { describe, expect, test } from "vitest";
import { SimulatedExternalProvider } from "../src/external-recs/simulated.ts";

describe("plat-simulated-provider-frozen", () => {
  test("plat-simulated-provider-frozen", () => {
    const provider = new SimulatedExternalProvider();
    expect(Object.isFrozen(provider.supportedDomains)).toBe(true);
    expect(Object.isFrozen(provider.supportedKinds)).toBe(true);
    expect(Object.isFrozen(provider.pacing)).toBe(true);
    expect(provider.pacing.burst).toBe(50);
    expect(() => { (provider as never).supportedDomains = ["evil"]; }).toThrow(); expect(provider.supportedDomains).toContain("friendship"); expect(() => { (provider as never).pacing = { ...provider.pacing, timeoutMs: 0 }; }).toThrow();
  });
});
