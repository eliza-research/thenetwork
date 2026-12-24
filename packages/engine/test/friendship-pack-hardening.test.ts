import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { friendshipGeo, friendshipPack } from "../src/packs/friendship/index.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 11, 12, 12);

describe("friendshipPack and friendshipGeo hardening", () => {
  it("resolves aliased member IDs in friendshipGeo.pairReason instead of bypassing beyond_transit_tolerance", () => {
    const input = {
      ...emptyInput(NOW),
      members: [
        baseMember("a", { homeCity: "nyc" }),
        baseMember("b", { homeCity: "nyc" }),
      ],
      presence: [
        { memberId: "a", city: "nyc" as const, type: "home" as const, areas: ["upper_west_side"] },
        { memberId: "b", city: "nyc" as const, type: "home" as const, areas: ["bay_ridge"] },
      ],
      facets: [
        facet("a", 1, "preference", "max travel", ["friendship:max_travel:5"]),
        facet("b", 1, "preference", "max travel", ["friendship:max_travel:5"]),
      ],
      idAliases: { "a-alias": "a", "b-alias": "b" },
    };
    const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed, friendshipPack);

    expect(friendshipGeo.pairReason!(w, "a", "b")).toBe("beyond_transit_tolerance");
    expect(friendshipGeo.pairReason!(w, "a-alias", "b-alias")).toBe("beyond_transit_tolerance");
  });

  it("filters non-string/duplicate entries safely in friendshipGeo.markets", () => {
    const cfg = {
      ...resolveConfig({ cities: ["nyc"] }),
      cities: ["nyc", "nyc", null as unknown as string, 123 as unknown as string, "sf"],
    };
    expect(friendshipGeo.markets(cfg as never)).toEqual(["nyc", "sf"]);
  });

  it("exposes immutable warmEdges ReadonlySet and deeply frozen pack metadata", () => {
    const warm = friendshipPack.ontology.warmEdges as unknown as Record<string, unknown>;
    expect(Object.isFrozen(warm)).toBe(true);
    expect("add" in warm).toBe(false);
    expect("delete" in warm).toBe(false);
    expect("clear" in warm).toBe(false);
    expect(friendshipPack.ontology.warmEdges.has("knows")).toBe(true);
    let callbackSet: ReadonlySet<string> | undefined;
    friendshipPack.ontology.warmEdges.forEach((_v, _v2, set) => {
      callbackSet = set;
    });
    expect(callbackSet).toBe(friendshipPack.ontology.warmEdges);
    expect("add" in (callbackSet as unknown as Record<string, unknown>)).toBe(false);
    expect("clear" in (callbackSet as unknown as Record<string, unknown>)).toBe(false);
    expect(Object.isFrozen(friendshipPack.ontology.lanes)).toBe(true);
    expect(Object.isFrozen(friendshipPack.ontology.objectives)).toBe(true);
    expect(friendshipPack.ontology.objectives.length).toBeGreaterThan(0);
    expect(Object.isFrozen(friendshipPack.ontology.objectives[0])).toBe(true);
    const firstObjective = friendshipPack.ontology.objectives[0]!;
    expect(firstObjective.pattern).toBeInstanceOf(RegExp);
    expect(firstObjective.pattern.source.length).toBeGreaterThan(0);
    expect(friendshipPack.ontology.objectives.some(o => o.pattern instanceof RegExp && o.pattern.test("looking for friends to hang out"))).toBe(true);
    expect(Object.isFrozen(friendshipPack.plans?.activities)).toBe(true);
    expect((friendshipPack.plans?.activities?.length ?? 0)).toBeGreaterThan(0);
    expect(Object.isFrozen(friendshipPack.plans?.activities?.[0])).toBe(true);
    expect(Object.isFrozen(friendshipPack.eligibility)).toBe(true);
  });
});
