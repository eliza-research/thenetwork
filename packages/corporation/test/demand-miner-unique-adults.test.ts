import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { AgeAuthority } from "../src/age-authority.ts";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";
import { DemandMiner, type RawDemandSignal } from "../src/self-evolution/demand-miner.ts";

function signal(idx: number, memberId: string, estimatedMonthlyValueUsd?: number): RawDemandSignal {
  return {
    signalId: `sig_${idx}`,
    topic: "running_club_calendar_sync",
    city: "nyc",
    source: "supply_gap",
    memberId,
    memberAgeEvidence: { personId: memberId.trim(), birthDate: "1994-05-14", statedAge: 32 },
    anonymizedSummary: "Adults want recurring calendar invites for weekend running circles",
    ...(estimatedMonthlyValueUsd !== undefined ? { estimatedMonthlyValueUsd } : {}),
  };
}

describe("demand-miner unique adult counting", () => {
  test("respelled member ids do not inflate the k floor", () => {
    const clock = new SimClock(Date.UTC(2026, 11, 13, 5, 0, 0));
    const ageAuthority = new AgeAuthority({ clock });
    const engine = new SelfEvolutionEngine({ clock, ageAuthority });
    const miner = new DemandMiner({ clock, ageAuthority, engine });

    const spellings = ["member_1", "Member_1", " member_1 ", "MEMBER_1"];
    const signals = Array.from({ length: 25 }, (_, i) => signal(i, spellings[i % spellings.length]!));
    const report = miner.mineQuarterlyMemos({ quarter: "2026-Q4", signals });
    expect(report.proposals).toHaveLength(0);
    expect(report.dropped).toHaveLength(1);
    expect(report.dropped[0]!.code).toBe("CLUSTER_K_TOO_SMALL");
    expect(report.dropped[0]!.uniqueAdultCount).toBe(1);
  });

  test("non-finite value estimates do not poison the TAM", () => {
    const clock = new SimClock(Date.UTC(2026, 11, 13, 5, 0, 0));
    const ageAuthority = new AgeAuthority({ clock });
    const engine = new SelfEvolutionEngine({ clock, ageAuthority });
    const miner = new DemandMiner({ clock, ageAuthority, engine });

    const signals = Array.from({ length: 25 }, (_, i) => signal(i, `adult_${i + 1}`, Number.NaN));
    const report = miner.mineQuarterlyMemos({ quarter: "2026-Q4", signals });
    expect(report.proposals).toHaveLength(1);
    expect(Number.isFinite(report.proposals[0]!.estimatedAnnualTamUsd)).toBe(true);
    expect(report.proposals[0]!.estimatedAnnualTamUsd).toBe(0);
  });
});
