import { describe, expect, test } from "vitest";
import { ADDITIONAL_COUNT_SCHEMAS, SCHEMAS } from "./backup/lib.ts";

describe("backup schemas", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(SCHEMAS)).toBe(true);
    expect(Object.isFrozen(ADDITIONAL_COUNT_SCHEMAS)).toBe(true);
  });
});
