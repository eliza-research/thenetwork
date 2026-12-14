import { describe, expect, test } from "vitest";
import { EMITTED, HELPERS } from "../../gen/typescript.ts";

describe("gen emitted/helper reserved names", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(EMITTED)).toBe(true);
    expect(Object.isFrozen(HELPERS)).toBe(true);
  });
});
