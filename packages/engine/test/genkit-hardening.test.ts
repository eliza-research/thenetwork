import { describe, expect, test } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { circleCandidate, eventMembers, label, pairCandidate, type GenCtx } from "../src/genkit.ts";
import { EngineRng } from "@thenetwork/core";
import { eventAnchor, secondEncounter } from "../src/packs/network/generators.ts";
import { networkPack } from "../src/packs/network/index.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import { World } from "../src/world.ts";

describe("genkit grounding, fit clamping, event tag trimming, and label hardening", () => {
  test("pairCandidate ignores blank tags, guards prototype memberIds in cited evidence, and clamps non-finite fit", () => {
    const now = Date.UTC(2026, 10, 16, 12);
    const input = emptyInput(now);
    input.members.push(baseMember("toString"), baseMember("bob"));
    input.intents.push(
      { id: "i1", memberId: "toString", category: "social", objective: "Meet friends", status: "active", createdAt: now - 1000, horizonDays: 30 },
      { id: "i2", memberId: "bob", category: "social", objective: "Meet friends", status: "active", createdAt: now - 1000, horizonDays: 30 },
    );
    input.facets.push(
      { id: "f-blank-1", memberId: "toString", kind: "fact", value: "empty", tags: ["   "], scope: "shareable", confidence: 1, provenance: "said" },
      { id: "f-blank-2", memberId: "bob", kind: "fact", value: "empty", tags: [""], scope: "shareable", confidence: 1, provenance: "said" },
    );
    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack);
    const pa = w.match.profileIn("toString", "Friend")!;
    const pb = w.match.profileIn("bob", "Friend")!;

    // Must not crash with TypeError: own is not iterable on memberId "toString"
    // Must not match blank tags ("   " / "") as grounding facets
    // Must clamp NaN/Infinity fit to finite >= 0
    const cand = pairCandidate(w, pa, pb, Number.NaN, {
      generator: "test",
      kind: "intro",
      category: "social",
      roles: {},
      format: "one_to_one",
      objective: "Coffee",
      evidence: {},
    });
    expect(cand.fit).toBe(0);
    expect(cand.evidence.toString).toEqual([]);
    expect(cand.evidence.bob).toEqual([]);
  });

  test("circleCandidate clamps negative and non-finite lowestPairValue and defines __proto__ own benefit", () => {
    const now = Date.UTC(2026, 10, 16, 12);
    const input = emptyInput(now);
    input.members.push(baseMember("__proto__"), baseMember("m2"));
    input.intents.push(
      { id: "i1", memberId: "__proto__", category: "social", objective: "Meet friends", status: "active", createdAt: now - 1000, horizonDays: 30 },
      { id: "i2", memberId: "m2", category: "social", objective: "Meet friends", status: "active", createdAt: now - 1000, horizonDays: 30 },
    );
    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack);
    const p1 = w.match.profileIn("__proto__", "Friend")!;
    const p2 = w.match.profileIn("m2", "Friend")!;

    const cand = circleCandidate(
      w,
      {
        members: [p1.id, p2.id],
        evidence: {
          size: 2,
          lowestPairValue: -50,
          pairValueTotal: -50,
          pairCount: 1,
          standingLow: 0,
          standingHigh: 0,
          uncertaintyTotal: 0,
        },
      },
      "Friend",
      {
        generator: "test",
        kind: "group",
        category: "social",
        roles: {},
        format: "small_group",
        objective: "Walk",
        evidence: {},
      },
    );
    expect(cand.fit).toBe(0);
    expect(Object.hasOwn(cand.benefit, "__proto__")).toBe(true);
  });

  test("eventMembers trims event tags before looking up tagPostings", () => {
    const now = Date.UTC(2026, 10, 16, 12);
    const input = emptyInput(now);
    input.members.push(baseMember("alice"));
    input.facets.push({
      id: "f1",
      memberId: "alice",
      kind: "interest",
      value: "coffee",
      tags: ["coffee"],
      scope: "shareable",
      confidence: 1,
      provenance: "said",
    });
    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack);
    const ctx: GenCtx = { w, memberExclusions: {}, rng: new EngineRng(1), unmatchedIntents: new Set() };
    const members = eventMembers(
      ctx,
      {
        id: "ev1",
        title: "Coffee Meetup",
        category: "social",
        city: "nyc",
        start: now + 3600_000,
        end: now + 7200_000,
        tags: ["  Coffee  "],
        capacity: 10,
      } as never,
      "guest",
      false,
    );
    expect(members).toEqual(["alice"]);
  });

  test("label skips blank tags and blank value segments", () => {
    expect(label({
      id: "f1", memberId: "a", kind: "interest", value: "trail running",
      tags: ["   ", "hiking"], scope: "shareable", confidence: 1, provenance: "said",
    })).toBe("hiking");

    expect(label({
      id: "f2", memberId: "a", kind: "interest", value: "   .  trail running",
      tags: [""], scope: "shareable", confidence: 1, provenance: "said",
    })).toBe("trail running");

    expect(label({
      id: "f3", memberId: "a", kind: "interest", value: "   ",
      tags: ["  "], scope: "shareable", confidence: 1, provenance: "said",
    })).toBeUndefined();
  });

  test("eventAnchor ranks padded event tags identically to trimmed tags when shortlisting", () => {
    const now = Date.UTC(2026, 10, 16, 12);
    const input = emptyInput(now);
    // 8 eligible members sorted lexicographically: m1..m6 have 1 event hit ("climbing") plus a distinct extra interest,
    // while z1 and z2 have 2 event hits ("climbing" + "tennis") so both enter the 6-member shortlist and form the top pair.
    const extraTags = ["music", "film", "cooking", "sailing", "running", "ceramics"];
    const ids = ["m1", "m2", "m3", "m4", "m5", "m6", "z1", "z2"];
    ids.forEach((id, idx) => {
      input.members.push(baseMember(id));
      input.intents.push({
        id: `i-${id}`,
        memberId: id,
        category: "social",
        objective: "Meet friends",
        status: "active",
        createdAt: now - 1000,
        horizonDays: 30,
      });
      input.facets.push({
        id: `f-climb-${id}`,
        memberId: id,
        kind: "interest",
        value: "bouldering and rock climbing",
        tags: ["climbing"],
        scope: "shareable",
        confidence: 1,
        provenance: "said",
      });
      if (idx < extraTags.length) {
        input.facets.push({
          id: `f-extra-${id}`,
          memberId: id,
          kind: "interest",
          value: extraTags[idx]!,
          tags: [extraTags[idx]!],
          scope: "shareable",
          confidence: 1,
          provenance: "said",
        });
      }
    });
    for (const id of ["z1", "z2"]) {
      input.facets.push({
        id: `f-tennis-${id}`,
        memberId: id,
        kind: "interest",
        value: "playing tennis on weekends",
        tags: ["tennis"],
        scope: "shareable",
        confidence: 1,
        provenance: "said",
      });
    }
    input.events!.push({
      id: "ev-padded",
      title: "Climbing & Tennis",
      category: "social",
      city: "sf",
      start: now + 3600_000,
      end: now + 7200_000,
      tags: ["  Climbing  ", "  Tennis  "],
      capacity: 20,
    } as never);
    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack);
    const ctx: GenCtx = { w, memberExclusions: {}, rng: new EngineRng(1), unmatchedIntents: new Set() };
    const cands = eventAnchor(ctx);
    expect(cands.length).toBeGreaterThan(0);
    expect(cands.some(c => c.participants.includes("z1") || c.participants.includes("z2"))).toBe(true);
    expect(cands.some(c => c.participants.includes("z1") && c.participants.includes("z2"))).toBe(true);
  });

  test("secondEncounter matches padded event tags for a mutually opted-in pair", () => {
    const now = Date.UTC(2026, 10, 16, 12);
    const input = emptyInput(now);
    const a = baseMember("alice");
    const b = baseMember("bob");
    a.prefs.formats = ["one_to_one", "event"];
    b.prefs.formats = ["one_to_one", "event"];
    input.members.push(a, b);
    input.intents.push(
      { id: "ia", memberId: "alice", category: "social", objective: "Friends", status: "active", createdAt: now - 86_400_000, horizonDays: 30 },
      { id: "ib", memberId: "bob", category: "social", objective: "Friends", status: "active", createdAt: now - 86_400_000, horizonDays: 30 },
    );
    input.facets.push(
      { id: "fa", memberId: "alice", kind: "interest", value: "climbing", tags: ["climbing"], scope: "shareable", confidence: 1, provenance: "said" },
      { id: "fb", memberId: "bob", kind: "interest", value: "climbing", tags: ["climbing"], scope: "shareable", confidence: 1, provenance: "said" },
    );
    input.interactions!.push({
      id: "opp-1",
      participants: ["alice", "bob"],
      category: "social",
      outcome: "completed",
      at: now - 2 * 86_400_000,
    } as never);
    input.feedback!.push(
      { from: "alice", about: "bob", opportunityId: "opp-1", repeatConsent: true, rating: 5, at: now - 86_400_000 } as never,
      { from: "bob", about: "alice", opportunityId: "opp-1", repeatConsent: true, rating: 5, at: now - 86_400_000 } as never,
    );
    input.events!.push({
      id: "ev-climb",
      title: "Bouldering Night",
      category: "social",
      city: "sf",
      start: now + 2 * 86_400_000,
      end: now + 2 * 86_400_000 + 7200_000,
      tags: ["  Climbing  "],
      capacity: 20,
    } as never);
    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack);
    const ctx: GenCtx = { w, memberExclusions: {}, rng: new EngineRng(1), unmatchedIntents: new Set() };
    const cands = secondEncounter(ctx);
    expect(cands.length).toBe(1);
    expect(cands[0]!.anchor?.id).toBe("ev-climb");
  });
});
