import { describe, expect, test } from "vitest";
import { productionCloudDelegation } from "../src/cloud-delegation.ts";

describe("plat-cloud-delegation-padded-secret", () => {
  test("plat-cloud-delegation-padded-secret", () => {
    const pad = " ".repeat(64);
    expect(() => productionCloudDelegation({ secret: `${pad}short${pad}`, now: () => 0 })).toThrow("service authority");
    expect(() => productionCloudDelegation({ secret: "x".repeat(32), now: () => 0 })).not.toThrow();
  });
});
