import { describe, expect, test } from "vitest";
import { SHAREABLE_FIELDS, VOIP_LINE_TYPES } from "../src/accounts.ts";

describe("shareable fields/VoIP types", () => {
  test("cannot be mutated through the export", () => {
    expect(VOIP_LINE_TYPES.has("voip")).toBe(true);
    expect(() => (VOIP_LINE_TYPES as Set<string>).delete("voip")).toThrow(TypeError);
    expect(() => (VOIP_LINE_TYPES as Set<string>).clear()).toThrow(TypeError);
    expect(Object.isFrozen(SHAREABLE_FIELDS)).toBe(true);
  });
});
