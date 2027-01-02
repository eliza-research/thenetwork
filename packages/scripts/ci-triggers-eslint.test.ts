import { describe, expect, test } from "vitest";
import { wholeSuiteTriggers } from "./ci-triggers.ts";

describe("wholeSuiteTriggers", () => {
  test("the root eslint config is a whole-suite trigger", () => {
    expect(wholeSuiteTriggers).toContain("**/eslint.config.*");
  });
  test("the existing config triggers stay", () => {
    expect(wholeSuiteTriggers).toContain("**/vitest.config.*");
    expect(wholeSuiteTriggers).toContain("**/package.json");
  });
});
