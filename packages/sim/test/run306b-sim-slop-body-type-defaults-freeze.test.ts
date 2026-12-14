import { describe, expect, test } from "vitest";
import { BODY_TYPE_DEFAULTS } from "../src/apps/slop/bodyType.ts";

describe("slop body-type defaults", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(BODY_TYPE_DEFAULTS)).toBe(true);
  });
});
