import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { AgeAuthority } from "../src/age-authority.ts";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";
import { DemandMiner, type RawDemandSignal } from "../src/self-evolution/index.ts";

function makeMiner() {
  const clock = new SimClock(Date.parse("2026-12-01T12:00:00Z"));
  const ageAuthority = new AgeAuthority({ clock });
  const engine = new SelfEvolutionEngine({ clock, ageAuthority });
  return new DemandMiner({ clock, ageAuthority, engine });
}

function signal(idx: number, memberId: string, evidencePersonId: string): RawDemandSignal {
  return {
    signalId: `sig_${idx}`,
    topic: "running_club_calendar_sync",
    city: "nyc",
    source: "supply_gap",
    memberId,
    memberAgeEvidence: { personId: evidencePersonId, birthDate: "1994-05-14", statedAge: 32 },
    anonymizedSummary: "Adults want recurring calendar invites for weekend running circles",
  };
}

describe("DemandMiner age-evidence subject binding", () => {
  test("one adult's evidence replayed across 25 distinct memberIds does not clear the k floor", () => {
    const miner = makeMiner();
    const signals = Array.from({ length: 25 }, (_, idx) =>
      signal(idx, `fake_member_${idx}`, "one_real_adult"),
    );
    const report = miner.mineQuarterlyMemos({ quarter: "2026-Q4", signals });
    expect(report.proposals).toHaveLength(0);
    expect(report.dropped).toHaveLength(1);
    expect(report.dropped[0]?.code).toBe("MINOR_SIGNALS_PROHIBITED");
    expect(report.dropped[0]?.uniqueAdultCount).toBe(0);
  });

  test("25 members whose evidence names themselves still propose a memo", () => {
    const miner = makeMiner();
    const signals = Array.from({ length: 25 }, (_, idx) =>
      signal(idx, idx === 0 ? " member_0 " : `member_${idx}`, `member_${idx}`),
    );
    const report = miner.mineQuarterlyMemos({ quarter: "2026-Q4", signals });
    expect(report.proposals).toHaveLength(1);
    expect(report.proposals[0]?.uniqueAdultCount).toBe(25);
  });
});
