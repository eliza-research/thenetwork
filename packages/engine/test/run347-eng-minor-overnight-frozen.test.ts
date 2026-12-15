import { describe, expect, test } from "vitest";
import { MINOR_OVERNIGHT } from "../src/attention.ts";

describe("eng-minor-overnight-frozen", () => {
  test("eng-minor-overnight-frozen", () => {
    expect(Object.isFrozen(MINOR_OVERNIGHT)).toBe(true);
    expect(MINOR_OVERNIGHT).toEqual([22, 7]);
  });
});
