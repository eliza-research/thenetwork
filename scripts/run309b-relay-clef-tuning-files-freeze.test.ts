import { describe, expect, test } from "vitest";
import { TUNING_FILES } from "./relay-clef-lib.ts";

describe("relay clef tuning files", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(TUNING_FILES)).toBe(true);
  });
});
