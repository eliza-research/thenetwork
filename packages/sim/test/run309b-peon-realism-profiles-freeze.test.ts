import { describe, expect, test } from "vitest";
import { REALISM_V1, REALISM_V2 } from "../src/apps/peon/world.ts";

describe("peon realism profiles", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(REALISM_V1)).toBe(true);
    expect(Object.isFrozen(REALISM_V2)).toBe(true);
    expect(Object.isFrozen(REALISM_V2.screening)).toBe(true);
    expect(Object.isFrozen(REALISM_V2.timing.deadlineWeeks)).toBe(true);
  });
});
