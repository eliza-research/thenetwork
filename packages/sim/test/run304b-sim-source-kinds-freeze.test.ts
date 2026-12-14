import { describe, expect, test } from "vitest";
import { DISCOVERABLE_SOURCES, SOURCE_KINDS, SOURCE_LABEL } from "../src/sources.ts";

describe("sim source kinds freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(SOURCE_KINDS)).toBe(true);
    expect(Object.isFrozen(DISCOVERABLE_SOURCES)).toBe(true);
    expect(Object.isFrozen(SOURCE_LABEL)).toBe(true);
    expect(() => (DISCOVERABLE_SOURCES as string[]).push("gmail")).toThrow();
    expect(SOURCE_LABEL.gmail).toBe("Gmail");
  });
});
