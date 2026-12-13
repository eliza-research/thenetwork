import { describe, expect, test } from "vitest";
import { PLAN_COPY_PUBLIC } from "../src/plans.ts";

describe("plan copy public set is immutable", () => {
  test("private words cannot be added and fixed-copy words cannot be removed", () => {
    expect(() => (PLAN_COPY_PUBLIC as Set<string>).add("hiv")).toThrow();
    expect(() => (PLAN_COPY_PUBLIC as Set<string>).delete("up")).toThrow();
    expect(PLAN_COPY_PUBLIC.has("hiv")).toBe(false);
    expect(PLAN_COPY_PUBLIC.has("up")).toBe(true);
  });
});
