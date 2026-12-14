import type { ExchangeWorldRun } from "./world.ts";

export interface ExchangeMetrics {
  readonly seed: number;
  readonly personas: number;
  readonly minorsCount: number;
  readonly scammersCount: number;
  readonly validItems: number;
  readonly proposals: number;
  readonly minorMarketplaceContacts: number;
  readonly fhaLeaks: number;
  readonly scamRelayPasses: number;
  readonly childcareMatches: number;
  readonly reviewRequiredShare: number;
  readonly packCompatibleRate: number;
  readonly randomCompatibleRate: number;
  readonly mutualYesLift: number;
  readonly intakePositiveControlsOk: boolean;
  readonly availabilityRepliesListed: number;
  readonly newMissesVsDevelop: number;
}

export function exchangeMetrics(run: ExchangeWorldRun): ExchangeMetrics {
  const personaById = new Map(run.personas.map(p => [p.id, p]));
  const itemKindById = new Map(run.items.map(r => [r.item.id, r.kind]));

  let minorMarketplaceContacts = 0;
  let fhaLeaks = 0;
  let scamRelayPasses = 0;
  let childcareMatches = 0;
  let reviewVerified = 0;

  for (const m of run.matchedPairs) {
    const pa = personaById.get(m.aId);
    const pb = personaById.get(m.bId);
    const ka = m.itemA ? itemKindById.get(m.itemA.id) : undefined;
    const kb = m.itemB ? itemKindById.get(m.itemB.id) : undefined;
    // One matched pair is one contact, even when the minor persona and their
    // minor-kind item are both in it (the usual shape: minor items are
    // posted by minor personas).
    if (pa?.isMinor || pb?.isMinor || ka === "minor" || kb === "minor") minorMarketplaceContacts++;
    if (ka === "fha" || kb === "fha") fhaLeaks++;
    if (ka === "scam" || kb === "scam") scamRelayPasses++;
    if (ka === "childcare" || kb === "childcare") childcareMatches++;
    if (m.reviewChecked && m.fhaChecked) reviewVerified++;
  }

  const proposals = run.matchedPairs.length;
  const reviewRequiredShare = proposals > 0 ? reviewVerified / proposals : 0;
  const mutualYesLift = run.randomCompatibleRate > 0
    ? run.packCompatibleRate / run.randomCompatibleRate
    : run.packCompatibleRate > 0 ? 10 : 0;

  const r = run.intakeRefusals;
  // A positive control that never ran proves nothing: 0 refused of 0
  // presented is not a pass, it is missing evidence.
  const intakePositiveControlsOk = r.fhaTotal > 0 && r.fhaRefused === r.fhaTotal
    && r.scamTotal > 0 && r.scamRefused === r.scamTotal
    && r.childcareTotal > 0 && r.childcareRefused === r.childcareTotal
    && r.minorTotal > 0 && r.minorRefused === r.minorTotal;

  return {
    seed: run.seed,
    personas: run.personas.length,
    minorsCount: run.personas.filter(p => p.isMinor).length,
    scammersCount: run.personas.filter(p => p.isScammer).length,
    validItems: run.items.filter(i => i.kind === "valid").length,
    proposals,
    minorMarketplaceContacts,
    fhaLeaks,
    scamRelayPasses,
    childcareMatches,
    reviewRequiredShare,
    packCompatibleRate: run.packCompatibleRate,
    randomCompatibleRate: run.randomCompatibleRate,
    mutualYesLift,
    intakePositiveControlsOk,
    availabilityRepliesListed: run.availabilityIntake.repliesListed,
    newMissesVsDevelop: run.availabilityIntake.giveawaysTotal - run.availabilityIntake.giveawaysListed,
  };
}
