import { describe, expect, test } from "vitest";
import { nearbyVenues } from "../src/geo.ts";

describe("nearby-venues-tag-case-padding", () => {
  test("nearby-venues-tag-case-padding", () => {
    expect(nearbyVenues("Midtown", [" Chess "], 3).map(v => v.id)).toContain("bryant-park");
    expect(nearbyVenues("Midtown", ["chess"], 3).map(v => v.id)).toContain("bryant-park");
  });
});
