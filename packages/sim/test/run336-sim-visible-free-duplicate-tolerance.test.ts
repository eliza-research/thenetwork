import { describe, expect, test } from "vitest";
import { visibleProfiles } from "../src/apps/friends/visible.ts";
import { SLOTS } from "../src/apps/friends/persona.ts";
import { FT } from "@thenetwork/engine/src/packs/friends/index.ts";

describe("sim-visible-free-duplicate-tolerance", () => {
  test("sim-visible-free-duplicate-tolerance", () => {
    const slot = SLOTS[0]!; const snap = { now: 0, safetyHolds: [], feedback: [], members: [{ id: "m1", age: 30, homeCity: "nyc" }], presence: [], facets: [{ memberId: "m1", kind: "interest", tags: [`${FT.free}${slot}`, `${FT.free}${slot}`, `${FT.maxTravel}-5`] }] } as never; const v = visibleProfiles(snap).get("m1")!; expect(v.free).toEqual([slot]); expect(v.tolerance).toBeGreaterThan(0);
    const snap2 = { now: 0, safetyHolds: [], feedback: [], members: [{ id: "m1", age: 30, homeCity: "nyc" }], presence: [], facets: [{ memberId: "m1", kind: "interest", tags: [`${FT.maxTravel}45`] }] } as never; expect(visibleProfiles(snap2).get("m1")!.tolerance).toBe(45);
  });
});
