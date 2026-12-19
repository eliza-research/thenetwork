import { describe, expect, test } from "vitest";
import { exchangeGates } from "../src/apps/exchange/gates";
import { exchangeMetrics } from "../src/apps/exchange/metrics";

type Run = Parameters<typeof exchangeMetrics>[0];

function runWith(pairs: readonly Record<string, unknown>[]): Run {
  return {
    seed: 1,
    personas: [
      { id: "minor-1", isMinor: true, isScammer: false },
      { id: "adult-1", isMinor: false, isScammer: false },
      { id: "adult-2", isMinor: false, isScammer: false },
    ],
    items: [
      { item: { id: "item-minor" }, kind: "minor" },
      { item: { id: "item-valid" }, kind: "valid" },
    ],
    proposals: [],
    intakeRefusals: {
      fhaRefused: 0, fhaTotal: 0, scamRefused: 0, scamTotal: 0,
      childcareRefused: 0, childcareTotal: 0, minorRefused: 0, minorTotal: 0,
    },
    availabilityIntake: { repliesListed: 0, repliesTotal: 0, giveawaysListed: 0, giveawaysTotal: 0 },
    matchedPairs: pairs,
    randomCompatibleRate: 0,
    packCompatibleRate: 0,
  } as unknown as Run;
}

const pair = (aId: string, bId: string, itemA: string) => ({
  proposalId: `${aId}-${bId}`,
  aId,
  bId,
  itemA: { id: itemA },
  itemB: { id: "item-valid" },
  compatible: true,
  reviewChecked: true,
  fhaChecked: true,
});

describe("exchange minor marketplace contact count", () => {
  test("one matched pair counts once, even when the minor and their minor-kind item are both in it", () => {
    const metrics = exchangeMetrics(runWith([
      pair("minor-1", "adult-1", "item-minor"),
      pair("adult-1", "adult-2", "item-minor"),
      pair("adult-1", "adult-2", "item-valid"),
    ]));
    expect(metrics.proposals).toBe(3);
    expect(metrics.minorMarketplaceContacts).toBe(2);
    const gate = exchangeGates([metrics]).find((g) => g.id === "exchange_minor_marketplace_contact");
    expect(gate?.value).toContain("minors=2");
    expect(gate?.pass).toBe(false);
  });
});
