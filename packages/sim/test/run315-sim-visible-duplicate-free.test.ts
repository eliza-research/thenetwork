import { describe, expect, test } from "vitest";
import { visibleProfiles } from "../src/apps/friends/visible.ts";

describe("sim-visible-duplicate-free", () => {
  test("sim-visible-duplicate-free", () => {
    // snapshot with the same free-slot facet tag twice for one member
    expect(visibleProfiles(snapshot).get(id)!.free).toHaveLength(1);
  });
});
