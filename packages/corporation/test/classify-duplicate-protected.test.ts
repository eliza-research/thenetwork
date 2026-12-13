import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("classifyAffectedPaths duplicates", () => {
  test("a protected path listed twice is reported once", () => {
    const cls = classifyAffectedPaths(["spec/lock.json", "./spec/lock.json", "spec/lock.json"]);
    expect(cls.protectedPaths).toEqual(["spec/lock.json"]);
  });
  test("distinct protected paths are all kept", () => {
    const cls = classifyAffectedPaths(["spec/lock.json", "pnpm-lock.yaml"]);
    expect(cls.protectedPaths).toHaveLength(2);
  });
});
