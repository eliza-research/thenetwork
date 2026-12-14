import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { AgeAuthority } from "../src/age-authority.ts";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";
import { DemandMiner, type RawDemandSignal } from "../src/self-evolution/index.ts";
describe("DemandMiner non-finite TAM", () => {
  test("NaN and Infinity estimates do not poison the memo TAM", () => {
    const clock = new SimClock(Date.parse("2026-12-01T12:00:00Z"));
    const ageAuthority = new AgeAuthority({ clock });
    const engine = new SelfEvolutionEngine({ clock, ageAuthority });
    const miner = new DemandMiner({ clock, ageAuthority, engine });
    const signals: RawDemandSignal[] = Array.from({ length: 25 }, (_, idx) => ({
      signalId: `sig_${idx + 1}`,
      topic: "running_club_calendar_sync",
      city: "nyc",
      source: "supply_gap",
      memberId: `member_${idx + 1}`,
      memberAgeEvidence: { personId: `member_${idx + 1}`, birthDate: "1994-05-14", statedAge: 32 },
      anonymizedSummary: "Adults want recurring calendar invites for weekend running circles",
      estimatedMonthlyValueUsd: idx === 0 ? NaN : idx === 1 ? Infinity : 10,
    }));
    const report = miner.mineQuarterlyMemos({ quarter: "2026-Q4", signals });
    expect(report.proposals).toHaveLength(1);
    expect(report.proposals[0]?.estimatedAnnualTamUsd).toBe(23 * 10 * 12);
  });
});
