import { describe, expect, test } from "vitest";
import { NETWORK_APP_IDS } from "../src/svc/contract.ts";

describe("core-network-app-ids-frozen", () => {
  test("core-network-app-ids-frozen", () => {
    expect(Object.isFrozen(NETWORK_APP_IDS)).toBe(true);
    expect(NETWORK_APP_IDS).toContain("ntwrk"); expect(NETWORK_APP_IDS).toHaveLength(4);
  });
});
