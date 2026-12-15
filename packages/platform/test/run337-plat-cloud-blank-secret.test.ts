import { describe, expect, test } from "vitest";
import { productionCloudDelegation } from "../src/cloud-delegation.ts";

describe("plat-cloud-blank-secret", () => {
  test("plat-cloud-blank-secret", () => {
    expect(() => productionCloudDelegation({ secret: " ".repeat(32), now: () => 0 })).toThrow();
    expect(() => productionCloudDelegation({ secret: "x".repeat(32), now: () => 0 })).not.toThrow();
    expect(() => productionCloudDelegation({ secret: " " + "x".repeat(32) + " ", now: () => 0 })).not.toThrow();
  });
});
