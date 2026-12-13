import { describe, expect, test } from "vitest";
import { NETWORK_GENERATORS } from "../src/packs/network/generators.ts";

describe("NETWORK_GENERATORS freeze", () => {
  test("the generator list and its entries are frozen", () => {
    expect(Object.isFrozen(NETWORK_GENERATORS)).toBe(true);
    expect(Object.isFrozen(NETWORK_GENERATORS[0])).toBe(true);
    expect(() => (NETWORK_GENERATORS as unknown as unknown[]).push({})).toThrow();
    expect(NETWORK_GENERATORS[0]!.name).toBe("intent_to_capability");
    expect(NETWORK_GENERATORS[NETWORK_GENERATORS.length - 1]!.name).toBe("network_growth");
  });
});
