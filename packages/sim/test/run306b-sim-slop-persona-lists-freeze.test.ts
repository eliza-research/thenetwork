import { describe, expect, test } from "vitest";
import { ADVERSARY_KINDS, DATE_ACTIVITIES, DEALBREAKERS, TASTE_DIMS } from "../src/apps/slop/persona.ts";

describe("slop persona lists", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(DEALBREAKERS)).toBe(true);
    expect(Object.isFrozen(DATE_ACTIVITIES)).toBe(true);
    expect(Object.isFrozen(TASTE_DIMS)).toBe(true);
    expect(Object.isFrozen(ADVERSARY_KINDS)).toBe(true);
  });
});
