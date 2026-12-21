import { describe, expect, test } from "vitest";
import { plantedEngineInput } from "../../sim/src/planted.ts";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { canonicalInput } from "../src/engine.ts";
import { familiarCircle, FRIENDSHIP_GENERATORS } from "../src/packs/friendship/generators.ts";
import { friendshipPack } from "../src/packs/friendship/index.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 10, 22, 6);

function makeFriendWorld() {
  const raw = canonicalInput(plantedEngineInput({ seed: "friend-gen-hardening", n: 40, lanes: ["Friend"], app: "friendship", minorShare: 0, now: NOW }).input);
  const w0 = new World(raw, resolveConfig({ seed: 1 }), localEmbed, friendshipPack);
  const edge = w0.match.edges("Friend")[0]!;
  const a = w0.match.profile(edge.a)!.memberId;
  const b = w0.match.profile(edge.b)!.memberId;
  const w = new World({ ...raw, idAliases: { member_alias: a } }, resolveConfig({ seed: 1 }), localEmbed, friendshipPack);
  return { w, a, b };
}

describe("friendship generators hardening", () => {
  test("freezes exported FRIENDSHIP_GENERATORS list and entries", () => {
    expect(Object.isFrozen(FRIENDSHIP_GENERATORS)).toBe(true);
    expect(Object.isFrozen(FRIENDSHIP_GENERATORS[0])).toBe(true);
  });

  test("familiarCircle rejects duplicate member IDs or aliases and non-finite pair values", () => {
    const { w, a, b } = makeFriendWorld();

    expect(familiarCircle(w, [a, a])).toBeUndefined();
    expect(familiarCircle(w, [a, "member_alias"])).toBeUndefined();

    const fakeW = Object.create(w);
    Object.defineProperty(fakeW, "match", {
      value: {
        profileIn: (id: string, lane: string) => w.match.profileIn(id, lane as "Friend"),
        value: () => Number.NaN,
      },
    });
    expect(familiarCircle(fakeW, [a, b])).toBeUndefined();
  });

  test("familiarCircle resolves member aliases to canonical profiles", () => {
    const { w, a, b } = makeFriendWorld();
    const direct = familiarCircle(w, [a, b]);
    const aliased = familiarCircle(w, ["member_alias", b]);
    expect(direct).toBeDefined();
    expect(aliased).toEqual(direct);
  });
});
