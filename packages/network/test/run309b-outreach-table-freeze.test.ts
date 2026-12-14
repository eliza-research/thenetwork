import { describe, expect, test } from "vitest";
import { OUTREACH } from "../src/outreach.ts";

describe("outreach budget/timing table", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(OUTREACH)).toBe(true);
    expect(Object.isFrozen(OUTREACH.budget)).toBe(true);
    expect(Object.isFrozen(OUTREACH.budget.open)).toBe(true);
  });
});
