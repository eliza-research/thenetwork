import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { buildProfiles, memberStructuredTags, type PackVectors } from "../src/match/profile.ts";
import { networkPack } from "../src/packs/network/index.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import { World } from "../src/world.ts";
import type { MemberId } from "@thenetwork/core";

describe("engine/match/profile hardening", () => {
  test("memberStructuredTags ignores Object.prototype keys like constructor/toString", () => {
    const input = emptyInput();
    input.members.push(baseMember("m-1"));
    input.entityTags = {
      "m-1": [{ tagId: "coffee", polarity: "has", domain: "friendship", privacyScope: "shareable", confidence: 0.9 }] as unknown as NonNullable<World["input"]["entityTags"]>[string],
    };
    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack);
    expect(memberStructuredTags(w, "constructor" as MemberId, "Friend")).toEqual([]);
    expect(memberStructuredTags(w, "toString" as MemberId, "Friend", true)).toEqual([]);
  });

  test("buildProfiles does not alias mutated segment partner arrays across entities", () => {
    const input = emptyInput();
    input.members.push(baseMember("m-1"), baseMember("m-2"));
    const sharedPartners: string[] = [];
    const vectors: PackVectors = {
      memberships: (_w, memberId) => [{ id: `ent-${memberId}`, lane: "Friend", side: "Peer", market: "sf", capacity: 1 }],
      tags: () => ({ offers: [], seeks: [], interests: [] }),
      standing: () => ({ standing: 50, uncertainty: 5 }),
      segment: (_w, entity) => {
        sharedPartners.length = 0;
        sharedPartners.push(entity.memberId === "m-1" ? "seg-b" : "seg-a");
        return { own: entity.memberId === "m-1" ? "seg-a" : "seg-b", partners: sharedPartners };
      },
    };
    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, { ...networkPack, vectors });
    const profiles = buildProfiles(w);
    const p1 = profiles.find(p => p.memberId === "m-1")!;
    const p2 = profiles.find(p => p.memberId === "m-2")!;
    expect([...p1.segment!.partners]).toEqual(["seg-b"]);
    expect([...p2.segment!.partners]).toEqual(["seg-a"]);
  });

  test("buildProfiles rejects mixed masked and unmasked entities", () => {
    const input = emptyInput();
    input.members.push(baseMember("m-1"), baseMember("m-2"));
    const vectors: PackVectors = {
      memberships: (_w, memberId) => [{ id: `ent-${memberId}`, lane: "Friend", side: "Peer", market: "sf", capacity: 1 }],
      tags: () => ({ offers: [], seeks: [], interests: [] }),
      standing: () => ({ standing: 50, uncertainty: 5 }),
      masks: (_w, entity) => (entity.memberId === "m-1" ? [{ own: 1, accepts: 1 }] : undefined as unknown as readonly { own: number; accepts: number }[]),
    };
    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, { ...networkPack, vectors });
    expect(() => buildProfiles(w)).toThrow(/masks/);
  });
});
