import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { friendshipPack } from "../src/packs/friendship/index.ts";
import { friendshipInfo } from "../src/packs/friendship/info.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";

describe("friendshipInfo stated travel tolerance", () => {
  test("a stated zero tolerance stays zero, and an unusable one falls back to the default", () => {
    const input = emptyInput();
    const stated: [string, string | undefined][] = [
      ["sam", "friendship:max_travel:0"],
      ["lee", "friendship:max_travel:25"],
      ["kim", "friendship:max_travel:"],
      ["ana", "friendship:max_travel:-10"],
      ["max", undefined],
    ];
    for (const [id, tag] of stated) {
      input.members.push(baseMember(id, { homeCity: "nyc" }));
      if (tag) input.facets.push(facet(id, 0, "fact", "travel", [tag]));
      input.presence.push({ memberId: id, city: "nyc", type: "home", areas: ["astoria"] });
    }
    const world = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed, friendshipPack);
    const info = friendshipInfo(world);
    expect(info.get("sam")?.tolerance).toBe(0);
    expect(info.get("lee")?.tolerance).toBe(25);
    expect(info.get("kim")?.tolerance).toBe(40);
    expect(info.get("ana")?.tolerance).toBe(40);
    expect(info.get("max")?.tolerance).toBe(40);
  });
});
