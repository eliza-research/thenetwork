import { describe, expect, test } from "vitest";
import { friendshipInfo } from "../src/packs/friendship/info.ts";

describe("friendshipInfo gender tags", () => {
  test("a padded or capitalised gender and openness tag still reads", () => {
    const world = {
      ids: ["m1"], now: 0,
      canonical: (id: string) => id,
      get: () => ({ m: { homeCity: "nyc", joinedAt: 0 }, presence: [] }),
      input: { facets: [{ memberId: "m1", scope: "matchable", tags: ["friendship:gender: Woman ", "friendship:open_gender: Women"] }] },
    };
    const info = friendshipInfo(world as never).get("m1" as never);
    expect(info?.friend.friendGender).toBe("GenderWoman");
    expect(info?.friend.friendOpenness).toBe("FriendshipWithWomen");
  });
});
