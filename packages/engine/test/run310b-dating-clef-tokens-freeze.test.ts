import { describe, expect, test } from "vitest";
import { CLEF_TOKENS_PER_PHOTO } from "../src/packs/dating/clef-fit/features.ts";

describe("dating Clef tokens per photo", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(CLEF_TOKENS_PER_PHOTO)).toBe(true);
    expect(Object.isFrozen(CLEF_TOKENS_PER_PHOTO.image)).toBe(true);
  });
});
