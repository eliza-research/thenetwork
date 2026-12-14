import { describe, expect, test } from "vitest";
import { PLAN_VENUES } from "../src/plans.ts";

describe("plan venues", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(PLAN_VENUES)).toBe(true);
    expect(Object.isFrozen(PLAN_VENUES[0])).toBe(true);
  });
});
