import { describe, expect, test } from "vitest";
import { REQUIRED_CODEOWNERS_PATHS } from "./ci-tier-guard.ts";

describe("required CODEOWNERS paths", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(REQUIRED_CODEOWNERS_PATHS)).toBe(true);
  });
});
