import { describe, expect, test } from "vitest";
import { APP_REASONS, DEFAULT_SLA_HOURS, PRIVATE_APPS } from "../src/apps.ts";

describe("private apps/reasons/SLA", () => {
  test("cannot be mutated through the export", () => {
    expect(PRIVATE_APPS.has("slop")).toBe(true);
    expect(() => (PRIVATE_APPS as Set<string>).add("ntwrk")).toThrow(TypeError);
    expect(() => (PRIVATE_APPS as Set<string>).delete("slop")).toThrow(TypeError);
    expect(() => (PRIVATE_APPS as Set<string>).clear()).toThrow(TypeError);
    expect(Object.isFrozen(APP_REASONS)).toBe(true);
    expect(Object.isFrozen(DEFAULT_SLA_HOURS)).toBe(true);
  });
});
