import { describe, expect, test } from "vitest";
import { AGE_LIAR_PINNED, CORP_PINNED } from "./corp.ts";

describe("pinned corp/age-liar sim plans", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(CORP_PINNED)).toBe(true);
    expect(Object.isFrozen(AGE_LIAR_PINNED)).toBe(true);
    expect(Object.isFrozen(CORP_PINNED.seeds)).toBe(true);
    expect(Object.isFrozen(AGE_LIAR_PINNED.seeds)).toBe(true);
  });
});
