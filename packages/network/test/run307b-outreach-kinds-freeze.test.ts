import { describe, expect, test } from "vitest";
import { ASK_KINDS, LANE_BUDGETS, NEVER_REPLY, PRD_BUDGETS, SLOT_KINDS } from "../src/outreach.ts";

describe("outreach kinds/budgets", () => {
  test("cannot be mutated through the export", () => {
    expect(ASK_KINDS.has("interview")).toBe(true);
    expect(() => (ASK_KINDS as Set<string>).add("x")).toThrow(TypeError);
    expect(() => (SLOT_KINDS as Set<string>).delete("interview")).toThrow(TypeError);
    expect(() => (NEVER_REPLY as Set<string>).clear()).toThrow(TypeError);
    expect(Object.isFrozen(PRD_BUDGETS)).toBe(true);
    expect(Object.isFrozen(LANE_BUDGETS)).toBe(true);
  });
});
