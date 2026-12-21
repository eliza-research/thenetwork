import { describe, expect, test } from "vitest";
import { buildCircles, circleEvidence, mfhgCoalitionNsw, repeatTables } from "../src/match/circles.ts";
import type { EntityId, MatchProfile } from "../src/match/profile.ts";
import type { MatchEdge } from "../src/match/search.ts";
import type { World } from "../src/world.ts";

const prof = (id: string, memberId = id): MatchProfile =>
  ({ id: id as EntityId, memberId, ordinal: 50, standing: 50, uncertainty: 0 }) as unknown as MatchProfile;

describe("circles seed truncation, repeat determinism, and member deduplication", () => {
  test("buildCircles does not lose valid circles when tied edge weights exceed K_SEED_DEGREE", () => {
    const profiles = Array.from({ length: 42 }, (_, i) => prof(`m${String(i).padStart(2, "0")}`));
    const edges: MatchEdge[] = [];
    for (let i = 0; i < profiles.length; i++) {
      for (let j = i + 1; j < profiles.length; j++) {
        edges.push({ a: profiles[i]!.id, b: profiles[j]!.id, value: 500, key: `${profiles[i]!.id}:${profiles[j]!.id}` });
      }
    }
    const limits = {
      circleMinimum: 3,
      circleMaximum: 6,
      circlePairFloor: 100,
      rules: { parityBand: 100 },
    } as Parameters<typeof buildCircles>[2];

    const result = buildCircles(
      edges,
      new Map(profiles.map(p => [p.id, p])),
      limits,
      () => 1,
    );
    expect(result).toHaveLength(7);
    expect(result.reduce((sum, circle) => sum + circle.members.length, 0)).toBe(42);
  });

  test("repeatTables is deterministic across feedback insertion order when positive timestamps tie", () => {
    const interactions = [
      { id: "opp-p", opportunityId: "opp-p", outcome: "completed", at: 5, participants: ["a", "b"] },
      { id: "opp-q", opportunityId: "opp-q", outcome: "completed", at: 6, participants: ["a", "b"] },
    ];
    const fbAP = { from: "a", about: "b", opportunityId: "opp-p", at: 10, wouldMeetAgain: true };
    const fbAQ = { from: "a", about: "b", opportunityId: "opp-q", at: 10, wouldMeetAgain: true };
    const fbBP = { from: "b", about: "a", opportunityId: "opp-p", at: 10, wouldMeetAgain: true };

    const profileMap = new Map<string, MatchProfile>([["a", prof("a")], ["b", prof("b")]]);
    const profileIn = (memberId: string) => profileMap.get(memberId);

    const worldFirst = { now: 20, interactions, feedback: [fbAP, fbAQ, fbBP] } as unknown as World;
    const worldSecond = { now: 20, interactions, feedback: [fbAQ, fbAP, fbBP] } as unknown as World;

    expect(repeatTables(worldFirst, profileIn)).toEqual(repeatTables(worldSecond, profileIn));
    expect(repeatTables(worldSecond, profileIn)).toEqual([["a", "b"]]);
  });

  test("circleEvidence and mfhgCoalitionNsw deduplicate distinct entity profiles sharing one memberId", () => {
    const first = prof("entity-a1", "member-a");
    const duplicateMember = prof("entity-a2", "member-a");
    const other = prof("entity-c", "member-c");
    const valueOf = (a: MatchProfile, b: MatchProfile) =>
      a.memberId === b.memberId ? undefined : 500;

    const evidence = circleEvidence([first, duplicateMember, other], valueOf);
    expect(evidence.size).toBe(2);
    expect(evidence.pairCount).toBe(1);
    expect(evidence.pairValueTotal).toBe(500);
    expect(mfhgCoalitionNsw([first, duplicateMember, other], valueOf))
      .toBe(mfhgCoalitionNsw([first, other], valueOf));
  });
});
