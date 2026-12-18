import { describe, expect, test } from "vitest";
import { DEFAULT_TOLERANCE } from "@thenetwork/engine/src/packs/friendship/index.ts";
import { visibleProfiles } from "../src/apps/friendship/visible.ts";
import type { FriendshipSnapshot } from "../src/apps/friendship/snapshot.ts";

const snapshotWith = (tag: string): FriendshipSnapshot => ({
  now: 0,
  members: [{ id: "mem_1", age: 30, homeCity: "nyc" }],
  presence: [],
  safetyHolds: [],
  feedback: [],
  facets: [{ memberId: "mem_1", kind: "preference", tags: [tag] }],
}) as unknown as FriendshipSnapshot;

describe("visibleProfiles stated travel tolerance", () => {
  test("a positive finite tolerance is kept", () => {
    expect(visibleProfiles(snapshotWith("friendship:max_travel:25")).get("mem_1" as never)?.tolerance).toBe(25);
  });

  test("a negative or infinite tolerance reads as the default", () => {
    for (const tag of ["friendship:max_travel:-5", "friendship:max_travel:Infinity", "friendship:max_travel:abc"]) {
      expect(visibleProfiles(snapshotWith(tag)).get("mem_1" as never)?.tolerance).toBe(DEFAULT_TOLERANCE);
    }
  });
});
