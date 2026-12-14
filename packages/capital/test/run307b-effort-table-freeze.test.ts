import { describe, expect, test } from "vitest";
import { EFFORT_TABLE } from "../src/levers.ts";

describe("effort table", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(EFFORT_TABLE)).toBe(true);
  });
});
