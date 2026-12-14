import { describe, expect, test } from "vitest";
import { SLOP_LIVE_PINNED } from "./slop-live.ts";

describe("pinned slop-live sim plan", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(SLOP_LIVE_PINNED)).toBe(true);
    expect(Object.isFrozen(SLOP_LIVE_PINNED.seeds)).toBe(true);
  });
});
