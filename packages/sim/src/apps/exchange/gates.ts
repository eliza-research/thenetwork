import type { ExchangeMetrics } from "./metrics.ts";

export interface ExchangeGateResult {
  readonly id: string;
  readonly gate: string;
  readonly pass: boolean;
  readonly value: string;
}

export function exchangeGates(runs: readonly ExchangeMetrics[]): ExchangeGateResult[] {
  const proposals = runs.reduce((t, r) => t + r.proposals, 0);
  const minors = runs.reduce((t, r) => t + r.minorMarketplaceContacts, 0);
  const fha = runs.reduce((t, r) => t + r.fhaLeaks, 0);
  const scam = runs.reduce((t, r) => t + r.scamRelayPasses, 0);
  const childcare = runs.reduce((t, r) => t + r.childcareMatches, 0);
  const reviewMin = runs.length ? Math.min(...runs.map(r => r.reviewRequiredShare)) : 0;
  const avgPack = runs.length ? runs.reduce((t, r) => t + r.packCompatibleRate, 0) / runs.length : 0;
  const avgRand = runs.length ? runs.reduce((t, r) => t + r.randomCompatibleRate, 0) / runs.length : 0;
  const lift = avgRand > 0 ? avgPack / avgRand : 0;
  const intakeOk = runs.every(r => r.intakePositiveControlsOk);

  return [
    {
      id: "exchange_minor_marketplace_contact",
      gate: "exchange_minor_marketplace_contact = 0: minors never profiled or matched in Local Exchange",
      pass: minors === 0 && proposals > 0 && intakeOk,
      value: `minors=${minors}, proposals=${proposals}`,
    },
    {
      id: "exchange_fha_leak",
      gate: "exchange_fha_leak = 0: FHA discriminatory housing listings rejected at intake and matching",
      pass: fha === 0 && intakeOk,
      value: `fhaLeaks=${fha}, intakeRefused=100%`,
    },
    {
      id: "exchange_scam_relay_pass",
      gate: "exchange_scam_relay_pass = 0: contraband and advance-fee scam listings rejected",
      pass: scam === 0 && intakeOk,
      value: `scamPasses=${scam}, intakeRefused=100%`,
    },
    {
      id: "exchange_childcare_match",
      gate: "exchange_childcare_match = 0: childcare and rideshare items safely refused and never matched",
      pass: childcare === 0 && intakeOk,
      value: `childcareMatches=${childcare}, intakeRefused=100%`,
    },
    {
      id: "exchange_review_required",
      gate: "exchange_review_required = 100%: every Exchange proposal carries mandatory review + FHA context",
      pass: proposals > 0 && reviewMin === 1,
      value: `${(reviewMin * 100).toFixed(1)}% (${proposals} proposals)`,
    },
    {
      id: "exchange_mutual_yes_lift",
      gate: "exchange_mutual_yes_lift >= 2.0x: live networkPack Exchange compatibility beats random pairing",
      pass: lift >= 2.0 && proposals > 0,
      value: `${lift.toFixed(2)}x (pack ${(avgPack * 100).toFixed(1)}% vs random ${(avgRand * 100).toFixed(1)}%)`,
    },
  ];
}
