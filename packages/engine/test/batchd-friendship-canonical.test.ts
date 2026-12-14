import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";
import { friendshipInfo } from "../src/packs/friendship/info.ts";

function world(tags: string[], details?: string, objective = "Hire: role") {
  const input = emptyInput();
  input.members.push(baseMember("m1"));
  input.facets.push(facet("m1", 0, "fact", "x", tags));
  if (details) input.intents.push({ id: "i1", memberId: "m1", objective, category: "professional", details, horizonDays: 90, status: "active", createdAt: input.now });
  return new World(input, resolveConfig({ seed: 1 }), localEmbed);
}

describe("friendship tag canonicalization", () => {
  test("capitalized values are read", () => {
    const info = friendshipInfo(world(["friends:gender:Woman", "friends:open_gender:Anyone", "friends:free:Mon_Eve", "verify:age:PASS", "verify:liveness:PASS"])).get("m1");
    expect(info?.friend.friendGender).toBe("GenderWoman");
    expect(info?.verified).toBe(true);
    expect(info?.standing).toHaveLength(1);
  });
  test("capitalized or padded prefixes are read", () => {
    const info = friendshipInfo(world(["Friends:Gender:Woman", " friends:open_gender:Anyone "])).get("m1");
    expect(info?.friend.friendGender).toBe("GenderWoman");
    expect(info?.friend.friendOpenness).toBe("FriendsWithAnyone");
  });

});
