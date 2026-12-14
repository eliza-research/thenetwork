import { describe, expect, test } from "vitest";
import { productionCloudDelegation } from "../src/cloud-delegation.ts";

describe("platform-cloud-blank-secret", () => {
  test("platform-cloud-blank-secret", () => {
    expect(() => productionCloudDelegation({ secret: " ".repeat(40), now: () => 0 })).toThrow();
  });
});
