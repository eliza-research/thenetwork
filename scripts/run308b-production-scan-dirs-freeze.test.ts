import { describe, expect, test } from "vitest";
import { PRODUCTION_SCAN_DIRS } from "./vibestack-emulate.ts";

describe("production scan dirs", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(PRODUCTION_SCAN_DIRS)).toBe(true);
  });
});
