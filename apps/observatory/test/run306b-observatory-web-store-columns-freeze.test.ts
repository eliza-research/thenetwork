import { describe, expect, test } from "vitest";
import { COLUMNS, DEFAULT_FILTERS, INACTIVE_PARTICIPANT_STATUS, OPEN, STATE_GROUPS } from "../web/store.ts";

describe("observatory web store columns", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(COLUMNS)).toBe(true);
    expect(Object.isFrozen(COLUMNS[0])).toBe(true);
    expect(Object.isFrozen(STATE_GROUPS)).toBe(true);
    expect(Object.isFrozen(DEFAULT_FILTERS)).toBe(true);
    expect(Object.isFrozen(DEFAULT_FILTERS.domains)).toBe(true);
    expect(OPEN.has("PROPOSED")).toBe(true);
    expect(() => (OPEN as Set<string>).delete("PROPOSED")).toThrow(TypeError);
    expect(() => (INACTIVE_PARTICIPANT_STATUS as Set<string>).clear()).toThrow(TypeError);
  });
});
