import { describe, expect, test } from "vitest";
import type { Edge, Facet, Member, Presence } from "@thenetwork/core";
import { buildProbe, warmMention, type ProbeSpec } from "../src/attention.ts";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import type { EngineInput } from "../src/types.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 10, 22, 16, 0);

function makeMember(id: string, name: string, over: Partial<Member> = {}): Member {
  return {
    id,
    name,
    age: 26,
    homeCity: "nyc",
    state: "normal",
    joinedAt: NOW - 30 * 86_400_000,
    unansweredProactive: 0,
    prefs: {
      categoriesOptIn: ["social", "hobby", "help", "events", "professional"],
      romanceOptIn: false,
      formats: ["one_to_one", "small_group"],
      maxTravelMinutes: 40,
      onlyWhenAsked: false,
      quietHours: [23, 7],
    },
    ...over,
  };
}

function makeWorld(members: Member[], edges: Edge[] = [], facets: Facet[] = []): World {
  const presence: Presence[] = members.map(m => ({
    memberId: m.id,
    city: "nyc",
    areas: ["williamsburg"],
    type: "home",
  }));
  const input: EngineInput = {
    now: NOW,
    members,
    facets,
    intents: [],
    presence,
    edges,
    recentProposals: [],
  };
  return new World(input, resolveConfig({}), localEmbed);
}

function makeSpec(over: Partial<ProbeSpec> = {}): ProbeSpec {
  return {
    proposalId: "p-1",
    kind: "intro",
    category: "social",
    objective: "coffee chat",
    tz: "America/New_York",
    window: { start: NOW + 86_400_000, end: NOW + 2 * 86_400_000 },
    ...over,
  };
}

function warmEdgesFor(via: string, targets: string[]): Edge[] {
  return targets.map(to => ({
    from: via,
    to,
    type: "knows",
    strength: 0.9,
    explicit: true,
    createdAt: NOW - 86_400_000,
  }));
}

describe("attention warmMention and buildProbe age-safety enforcement", () => {
  test("warmMention refuses ageConflict and failed-age-check mutuals as well as minor/conflicted recipients or peers", () => {
    const alice = makeMember("alice", "Alice Rivera");
    const bob = makeMember("bob", "Bob Chen");
    const sam = makeMember("sam", "Sam Patel");
    const samConflicted = makeMember("sam_c", "Sam Conflict", { age: 25, ageConflict: true });
    const samFailed = makeMember("sam_f", "Sam Failed", { age: 25 });
    const teen = makeMember("teen", "Taylor Minor", { age: 16 });
    const conflictedPeer = makeMember("peer_c", "Jordan Conflict", { age: 24, ageConflict: true });
    const extra1 = makeMember("e1", "Extra One");
    const extra2 = makeMember("e2", "Extra Two");
    const extra3 = makeMember("e3", "Extra Three");

    const edges = [
      ...warmEdgesFor("sam", ["alice", "bob", "teen", "peer_c", "e1", "e2", "e3"]),
      ...warmEdgesFor("sam_c", ["alice", "bob", "e1", "e2", "e3"]),
      ...warmEdgesFor("sam_f", ["alice", "bob", "e1", "e2", "e3"]),
    ];
    const facets: Facet[] = [
      {
        id: "f_sam_fail",
        memberId: "sam_f",
        kind: "fact",
        value: "age check failed",
        tags: ["verify:age:fail"],
        scope: "agent_private",
        provenance: "vouched",
        confidence: 1,
        validFrom: NOW - 86_400_000,
      },
    ];

    const w = makeWorld([alice, bob, sam, samConflicted, samFailed, teen, conflictedPeer, extra1, extra2, extra3], edges, facets);

    // Control: verified adult mutual between two verified adults succeeds.
    expect(warmMention(w, "sam", "alice", ["bob"], () => true, "social")).toBe("Sam");

    // Age-conflicted or failed-age-check mutual must be refused.
    expect(warmMention(w, "sam_c", "alice", ["bob"], () => true, "social")).toBeNull();
    expect(warmMention(w, "sam_f", "alice", ["bob"], () => true, "social")).toBeNull();

    // Minor or age-conflicted recipient or peer must never receive a warm mention.
    expect(warmMention(w, "sam", "teen", ["bob"], () => true, "social")).toBeNull();
    expect(warmMention(w, "sam", "alice", ["teen"], () => true, "social")).toBeNull();
    expect(warmMention(w, "sam", "peer_c", ["bob"], () => true, "social")).toBeNull();
    expect(warmMention(w, "sam", "alice", ["peer_c"], () => true, "social")).toBeNull();
  });

  test("buildProbe refuses probes involving ageConflict or failed-age-check members even when stated age is >= 18", () => {
    const alice = makeMember("alice", "Alice Rivera", { age: 25 });
    const bob = makeMember("bob", "Bob Chen", { age: 26 });
    const conflicted = makeMember("conflicted", "Casey Conflict", { age: 24, ageConflict: true });
    const failed = makeMember("failed", "Drew Failed", { age: 27 });
    const facets: Facet[] = [
      {
        id: "f_failed_age",
        memberId: "failed",
        kind: "fact",
        value: "age check failed",
        tags: ["verify:age:fail"],
        scope: "agent_private",
        provenance: "vouched",
        confidence: 1,
        validFrom: NOW - 86_400_000,
      },
    ];

    const w = makeWorld([alice, bob, conflicted, failed], [], facets);

    // Control: two verified adults produce a probe.
    expect(buildProbe(w, makeSpec(), "alice", ["bob"], NOW)).not.toBeNull();

    // ageConflict member (recipient or other) must be refused by candidateAgeReason.
    expect(buildProbe(w, makeSpec(), "alice", ["conflicted"], NOW)).toBeNull();
    expect(buildProbe(w, makeSpec(), "conflicted", ["alice"], NOW)).toBeNull();

    // Failed age-check member (recipient or other) must also be refused.
    expect(buildProbe(w, makeSpec(), "alice", ["failed"], NOW)).toBeNull();
    expect(buildProbe(w, makeSpec(), "failed", ["alice"], NOW)).toBeNull();
  });
});
