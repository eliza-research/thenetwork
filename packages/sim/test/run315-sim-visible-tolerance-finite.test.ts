import { describe, expect, test } from "vitest";
import { visibleProfiles } from "../src/apps/friends/visible.ts";

describe("sim-visible-tolerance-finite", () => {
  test("sim-visible-tolerance-finite", () => {
    // facet tag with maxTravel Infinity / -5
    expect(visibleProfiles(snapshot).get(id)!.tolerance).toBe(DEFAULT_TOLERANCE);
  });
});
