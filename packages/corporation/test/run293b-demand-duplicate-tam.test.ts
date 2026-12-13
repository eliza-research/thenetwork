import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { AgeAuthority } from "../src/age-authority.ts";
import { SelfEvolutionEngine } from "../src/self-evolution.ts";
import { DemandMiner, type RawDemandSignal } from "../src/self-evolution/index.ts";

describe("demand-miner duplicate signals", () => {
  test("resubmitting every signal does not change the cluster TAM", () => {
    const clock = new SimClock(Date.parse("2026-12-01T12:00:00Z"));
    const ageAuthority = new AgeAuthority({ clock });
    const engine = new SelfEvolutionEngine({ clock, ageAuthority });
    const miner = new DemandMiner({ clock, ageAuthority, engine });
    const signals: RawDemandSignal[] = Array.from({ length: 25 }, (_, i) => ({
      signalId: `sig_${i + 1}`,
      topic: "running_club_calendar_sync",
      city: "nyc",
      source: "supply_gap",
      memberId: `member_${i + 1}`,
      memberAgeEvidence: { personId: `member_${i + 1}`, birthDate: "1994-05-14", statedAge: 32, ageConflict: false },
      anonymizedSummary: "Adults want recurring calendar invites for weekend running circles",
      estimatedMonthlyValueUsd: 10,
    }));
    const once = miner.mineQuarterlyMemos({ quarter: "2026-Q4", signals });
    const twice = miner.mineQuarterlyMemos({ quarter: "2026-Q4", signals: [...signals, ...signals] });
    expect(once.proposals[0]?.estimatedAnnualTamUsd).toBe(25 * 10 * 12);
    expect(twice.proposals[0]?.estimatedAnnualTamUsd).toBe(once.proposals[0]?.estimatedAnnualTamUsd);
    expect(twice.proposals[0]?.uniqueAdultCount).toBe(25);
  });
});
