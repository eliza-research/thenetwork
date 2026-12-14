import { describe, expect, test } from "vitest";
import { HUMOR_REGISTERS, SPEND_TIERS } from "../src/strata-shared.ts";

describe("sim humor registers/spend tiers", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(HUMOR_REGISTERS)).toBe(true);
    expect(Object.isFrozen(SPEND_TIERS)).toBe(true);
  });
});
