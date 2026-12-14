import { describe, expect, test } from "vitest";
import { REPORT_RATE } from "../src/apps/slop/behavior.ts";

describe("slop report rates", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(REPORT_RATE)).toBe(true);
  });
});
