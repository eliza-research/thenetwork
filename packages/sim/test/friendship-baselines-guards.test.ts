import { describe, expect, it } from "vitest";
import { Rng } from "@thenetwork/core";
import { greedyPopular, oracleMatcher, randomWithinArea } from "../src/apps/friendship/baselines.ts";
import { FriendshipOracle } from "../src/apps/friendship/oracle.ts";
import { type FriendshipWorld } from "../src/apps/friendship/world.ts";
import { buildFriendshipSnapshot, emptyFriendshipState } from "../src/apps/friendship/snapshot.ts";
import { generateFriendshipPersonas } from "../src/apps/friendship/persona.ts";

describe("friendship baselines resilience guards", () => {
  it("skips visible profiles with unknown home neighborhoods and reads checkIns via own properties", () => {
    const personas = generateFriendshipPersonas({ seed: 19, n: 8, minorShare: 0, minorLiarShare: 0, adultPoserShare: 0, adversaryShares: {} });
    const state = emptyFriendshipState();
    const snap = buildFriendshipSnapshot(personas, state);
    const badId = personas[0]!.id;
    const corruptedFacets = snap.facets.map(f =>
      f.memberId === badId
        ? { ...f, tags: f.tags.map(t => (t.startsWith("friend:home:") ? "friend:home:unknown_hood_xyz" : t)) }
        : f,
    );
    const corruptedPresence = snap.presence.map(p =>
      p.memberId === badId ? { ...p, areas: ["unknown_hood_xyz"] } : p,
    );
    const protoCheckIns = Object.create({ [personas[1]!.id]: ["thu_eve"] });
    const guardedSnap = { ...snap, facets: corruptedFacets, presence: corruptedPresence, checkIns: protoCheckIns };

    expect(() => randomWithinArea.propose({ week: 0, snapshot: guardedSnap, rng: new Rng(1) })).not.toThrow();
    expect(() => greedyPopular.propose({ week: 0, snapshot: guardedSnap, rng: new Rng(1) })).not.toThrow();
  });

  it("ignores future outcomes, deduplicates repeat attendees, and tolerates unknown attendee ids in oracleMatcher", async () => {
    const personas = generateFriendshipPersonas({ seed: 31, n: 6, minorShare: 0, minorLiarShare: 0, adultPoserShare: 0, adversaryShares: {} });
    const oracle = new FriendshipOracle(personas, 31);
    const state = emptyFriendshipState();
    const now = state.now;
    const p0 = personas[0]!;
    const p1 = personas[1]!;
    const lastEnjoy = new Map([[p0.id, 0.9], [p1.id, 0.9]]);

    state.outcomes.push(
      {
        at: now + 5 * 86400000,
        activityId: "coffee_crawl",
        attended: [p0.id, p1.id],
        positive: [],
      } as unknown as (typeof state.outcomes)[number],
      {
        at: now - 2 * 86400000,
        activityId: "coffee_crawl",
        attended: [p0.id, p0.id, "ghost-member-id"],
        positive: [],
      } as unknown as (typeof state.outcomes)[number],
    );

    const world = { personas, oracle, state, lastEnjoy } as unknown as FriendshipWorld;
    const snap = buildFriendshipSnapshot(personas, state);
    const matcher = oracleMatcher(world);
    const proposals = await matcher.propose({ week: 1, snapshot: snap, rng: new Rng(3) });
    expect(proposals.filter(p => p.kind === "repeat")).toEqual([]);
  });
});
