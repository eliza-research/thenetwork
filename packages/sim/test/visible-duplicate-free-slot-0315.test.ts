import { describe, expect, test } from "vitest";
import { FT } from "@thenetwork/engine/src/packs/friendship/index.ts";
import { SLOTS } from "../src/apps/friendship/persona.ts";
import type { FriendshipSnapshot } from "../src/apps/friendship/snapshot.ts";
import { visibleProfiles } from "../src/apps/friendship/visible.ts";

const snapshotWith = (tags: string[]): FriendshipSnapshot => ({
  now: 0,
  safetyHolds: [],
  feedback: [],
  members: [{ id: "m1", age: 30, homeCity: "nyc" }],
  presence: [],
  facets: [{ memberId: "m1", kind: "availability", tags }],
} as unknown as FriendshipSnapshot);

describe("visibleProfiles free slots", () => {
  test("the same free-slot tag repeated lists the slot once", () => {
    const slot = SLOTS[0]!;
    const tag = `${FT.free}${slot}`;
    const profiles = visibleProfiles(snapshotWith([tag, tag, tag]));
    expect(profiles.get("m1" as never)?.free).toEqual([slot]);
  });

  test("two different free slots both list", () => {
    const [a, b] = [SLOTS[0]!, SLOTS[1]!];
    const profiles = visibleProfiles(snapshotWith([`${FT.free}${a}`, `${FT.free}${b}`]));
    expect(profiles.get("m1" as never)?.free).toEqual([a, b]);
  });
});
