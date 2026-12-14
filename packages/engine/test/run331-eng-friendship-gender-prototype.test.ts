import { describe, expect, test } from "vitest";
import { friendshipInfo } from "../src/packs/friendship/info.ts";

describe("eng-friendship-gender-prototype", () => {
  test("eng-friendship-gender-prototype", () => {
    const world = { input: { facets: [{ memberId: "f1", scope: "matchable", tags: ["friends:gender:constructor", "friends:open_gender:constructor"] }] }, ids: ["f1"], canonical: (id: string) => id, now: 0, get: () => ({ m: { homeCity: "nyc", joinedAt: 0 }, presence: [] }) }; const info = friendshipInfo(world as never).get("f1" as never)!; expect(info.friend.friendGender).toBe("GenderUnstated"); expect(typeof info.friend.friendOpenness).toBe("string");
    const world2 = { input: { facets: [{ memberId: "f1", scope: "matchable", tags: ["friends:gender:woman", "friends:open_gender:anyone"] }] }, ids: ["f1"], canonical: (id: string) => id, now: 0, get: () => ({ m: { homeCity: "nyc", joinedAt: 0 }, presence: [] }) }; const info2 = friendshipInfo(world2 as never).get("f1" as never)!; expect(info2.friend.friendGender).toBe("GenderWoman");
  });
});
