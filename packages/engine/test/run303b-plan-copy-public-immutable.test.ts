import { describe, expect, test } from "vitest";
import { PLAN_COPY_PUBLIC } from "../src/plans.ts";

describe("public plan copy words are immutable", () => {
  test("words cannot be added or removed through the export", () => {
    const word = [...PLAN_COPY_PUBLIC][0]!;
    expect(() => (PLAN_COPY_PUBLIC as Set<string>).delete(word)).toThrow();
    expect(() => (PLAN_COPY_PUBLIC as Set<string>).add("canaryword")).toThrow();
    expect(PLAN_COPY_PUBLIC.has(word)).toBe(true);
    expect(PLAN_COPY_PUBLIC.has("canaryword")).toBe(false);
  });
});
