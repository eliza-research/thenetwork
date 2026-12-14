import { describe, expect, test } from "vitest";
import { friendshipPack, localEmbed, resolveConfig, World } from "../src/index.ts";
import { friendshipInfo } from "../src/packs/friendship/info.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";

describe("friendship tag values named like Object members", () => {
  test("an unknown slot/gender/openness named like an Object member reads as unstated, not inherited", () => {
    const input = emptyInput();
    input.members.push(baseMember("f1", { homeCity: "nyc" }));
    input.facets.push(facet("f1", 0, "preference", "Friend prefs", [
      "friendship:free:constructor",
      "friendship:free:fri_eve",
      "friendship:gender:constructor",
      "friendship:open_gender:toString",
    ], "matchable"));
    const w = new World(input, resolveConfig({}), localEmbed, friendshipPack);
    const info = friendshipInfo(w).get("f1")!;
    // Only the real slot is standing availability; "constructor" is not a slot.
    expect(info.standing).toEqual([
      expect.objectContaining({ byDay: [5], startHour: 19, endHour: 22 }),
    ]);
    expect(info.friend.friendGender).toBe("GenderUnstated");
    expect(info.friend.friendOpenness).toBe("FriendsWithAnyone");
  });
});
