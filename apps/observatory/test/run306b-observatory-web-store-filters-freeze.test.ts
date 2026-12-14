import { describe, expect, test } from "vitest";
import { DEFAULT_DOMAINS, DRAWER_TABS, EDGE_TYPES, MEMBER_FILTERS, ORIGIN_LABEL, RANGES, REVIEW_REASONS } from "../web/store.ts";

describe("observatory web store filters", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(DEFAULT_DOMAINS)).toBe(true);
    expect(Object.isFrozen(DRAWER_TABS)).toBe(true);
    expect(Object.isFrozen(EDGE_TYPES)).toBe(true);
    expect(Object.isFrozen(RANGES)).toBe(true);
    expect(Object.isFrozen(RANGES[0])).toBe(true);
    expect(Object.isFrozen(MEMBER_FILTERS)).toBe(true);
    expect(Object.isFrozen(ORIGIN_LABEL)).toBe(true);
    expect(Object.isFrozen(REVIEW_REASONS)).toBe(true);
    expect(Object.isFrozen(REVIEW_REASONS[0])).toBe(true);
  });
});
