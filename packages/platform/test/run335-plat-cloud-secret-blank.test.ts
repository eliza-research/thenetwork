import { describe, expect, test } from "vitest";
import { productionCloudDelegation } from "../src/cloud-delegation.ts";

describe("plat-cloud-secret-blank", () => {
  test("plat-cloud-secret-blank", () => {
    expect(() => productionCloudDelegation({ secret: " ".repeat(40), now: () => 0, env: {} })).toThrow(/service authority/);
    expect(productionCloudDelegation({ secret: "x".repeat(40), now: () => 0, env: {} })).toBeDefined(); expect(() => productionCloudDelegation({ secret: "  " + "x".repeat(36) + "  ", now: () => 0, env: {} })).toThrow(/service authority/); expect(() => productionCloudDelegation({ secret: "x".repeat(20) + " " + "x".repeat(20), now: () => 0, env: {} })).toThrow(/service authority/);
  });
});
