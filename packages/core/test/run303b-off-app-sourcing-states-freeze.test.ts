import { describe, expect, test } from "vitest";
import { OFF_APP_PRESERVED_SOURCING_STATES } from "../src/externalMatchmaker.ts";

describe("off-app preserved sourcing states freeze", () => {
  test("the state list is frozen", () => {
    expect(Object.isFrozen(OFF_APP_PRESERVED_SOURCING_STATES)).toBe(true);
    expect(() => (OFF_APP_PRESERVED_SOURCING_STATES as string[]).length = 0).toThrow();
    expect(OFF_APP_PRESERVED_SOURCING_STATES).toContain("venue_verified_booked");
  });
});
