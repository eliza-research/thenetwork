export type HumorRegister = "dry_ironic" | "absurdist" | "warm_earnest" | "nerdy_wordplay" | "roast_banter";
export const HUMOR_REGISTERS: readonly HumorRegister[] = [
  "dry_ironic", "absurdist", "warm_earnest", "nerdy_wordplay", "roast_banter",
];

export type SpendComfortTier = "free" | "low" | "moderate" | "high" | "unconstrained";
export const SPEND_TIERS: readonly SpendComfortTier[] = [
  "free", "low", "moderate", "high", "unconstrained",
];

export interface DunbarOpenSlots {
  inner5: boolean;
  sympathy15: boolean;
  affinity50: boolean;
}

export function spendTierIndex(tier: SpendComfortTier): number {
  const idx = SPEND_TIERS.indexOf(tier);
  return idx >= 0 ? idx : 2;
}

export function extractiveGroupDrag(
  ownExtraction: number,
  maxOtherExtraction: number,
  groupSize: number,
  threshold = 0.65,
  ownCeiling = 0.45,
  penalty = 0.18,
): number {
  const safeThreshold = Number.isFinite(threshold) ? Math.min(1, Math.max(0, threshold)) : 0.65;
  const safeCeiling = Number.isFinite(ownCeiling) ? Math.min(1, Math.max(0, ownCeiling)) : 0.45;
  return groupSize >= 3 && maxOtherExtraction >= safeThreshold && ownExtraction < safeCeiling ? penalty : 0;
}
