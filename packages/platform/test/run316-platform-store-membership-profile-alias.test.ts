import { describe, expect, test } from "vitest";
import { MemoryPeopleStore } from "../src/store.ts";

describe("platform-store-membership-profile-alias", () => {
  test("platform-store-membership-profile-alias", () => {
    const s = new MemoryPeopleStore();
    await s.putMembership({ app: "slop", personId: "p1", memberId: "m1", state: "active", review: null, firstName: "A", profile: { lanesPreferences: { publicTags: ["x"] } }, joinedAt: 1, leftAt: null });
    const m = await s.getMembership("p1", "slop");
    (m!.profile.lanesPreferences as { publicTags: string[] }).publicTags.push("y");
    expect(((await s.getMembership("p1", "slop"))!.profile.lanesPreferences as { publicTags: string[] }).publicTags).toEqual(["x"]);
  });
});
