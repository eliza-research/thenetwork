import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { standingObservations } from "../src/match/standing.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import type { MemberStandingRow } from "../src/types.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 11, 12, 12);

describe("match/standing observations hardening", () => {
  it("ignores null, malformed, or non-string-evidence standing rows instead of crashing or poisoning history", () => {
    const input = emptyInput(NOW);
    input.members.push(baseMember("m1"));
    input.memberStanding = [
      null as unknown as MemberStandingRow,
      {
        memberId: "m1",
        lane: "Intro",
        side: "Peer",
        value: 80,
        observedAt: NOW - 1000,
        evidenceIds: [123 as unknown as string, ""],
      },
    ];
    const w = new World(input, resolveConfig({}), localEmbed);
    const updates: MemberStandingRow[] = [];
    const observe = standingObservations(w, updates);
    // Should ignore corrupted prior row and observe fresh target cleanly
    const val = observe({ memberId: "m1", lane: "Intro", side: "Peer" }, 20, ["src-1"]);
    expect(val).toBe(20);
    expect(updates.length).toBe(1);
    expect(updates[0]!.value).toBe(20);
  });

  it("handles non-array memberStanding and malformed sourceIds gracefully", () => {
    const input = emptyInput(NOW);
    input.members.push(baseMember("m1"));
    input.memberStanding = "corrupt" as unknown as MemberStandingRow[];
    const w = new World(input, resolveConfig({}), localEmbed);
    const updates: MemberStandingRow[] = [];
    const observe = standingObservations(w, updates);
    const val = observe(
      { memberId: "m1", lane: "Intro", side: "Peer" },
      30,
      [null as unknown as string, "", "valid-src"],
    );
    expect(val).toBe(30);
    expect(updates[0]!.evidenceIds.length).toBe(1);
  });

  it("refuses to treat a prior row with empty evidenceIds as authorized history when no evidence is recorded", () => {
    const input = emptyInput(NOW);
    input.members.push(baseMember("m1"));
    input.memberStanding = [
      {
        memberId: "m1",
        lane: "Intro",
        side: "Peer",
        value: 95,
        observedAt: NOW - 1000,
        evidenceIds: [],
      },
    ];
    const w = new World(input, resolveConfig({}), localEmbed);
    const observe = standingObservations(w);
    // Prior row had 0 evidenceIds; must not vacuously authorize stale standing=95 over target=20
    const val = observe({ memberId: "m1", lane: "Intro", side: "Peer" }, 20, []);
    expect(val).toBe(20);
  });
});
