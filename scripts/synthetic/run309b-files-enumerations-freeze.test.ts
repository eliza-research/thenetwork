import { describe, expect, test } from "vitest";
import { CATEGORIES, CITIES, EDGE_TYPES, FACET_KINDS, FILES, FORMATS, HIDDEN_ONLY_KEYS, INTENT_STATUS, PRESENCE_TYPES, PROVENANCES, SCOPES, SENSITIVE_CATEGORIES, SOURCE_KINDS_ALL, SOURCE_LINKS, SOURCE_STATUSES, STATES } from "./common.ts";

describe("synthetic files/enumerations/hidden-only keys", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(FILES)).toBe(true);
    expect(Object.isFrozen(CITIES)).toBe(true);
    expect(Object.isFrozen(STATES)).toBe(true);
    expect(Object.isFrozen(SCOPES)).toBe(true);
    expect(Object.isFrozen(PROVENANCES)).toBe(true);
    expect(Object.isFrozen(FACET_KINDS)).toBe(true);
    expect(Object.isFrozen(CATEGORIES)).toBe(true);
    expect(Object.isFrozen(EDGE_TYPES)).toBe(true);
    expect(Object.isFrozen(SOURCE_KINDS_ALL)).toBe(true);
    expect(Object.isFrozen(SENSITIVE_CATEGORIES)).toBe(true);
    expect(Object.isFrozen(SOURCE_STATUSES)).toBe(true);
    expect(Object.isFrozen(SOURCE_LINKS)).toBe(true);
    expect(Object.isFrozen(FORMATS)).toBe(true);
    expect(Object.isFrozen(PRESENCE_TYPES)).toBe(true);
    expect(Object.isFrozen(INTENT_STATUS)).toBe(true);
    expect(Object.isFrozen(HIDDEN_ONLY_KEYS)).toBe(true);
  });
});
