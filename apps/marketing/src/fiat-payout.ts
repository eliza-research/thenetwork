import type { BudgetEntry, Campaign, MarketingTask, PayoutRail } from "./types.ts";

export type FiatRail = Extract<PayoutRail, "fiat_stripe" | "fiat_tremendous">;

export interface VerifiedFiatDestination {
  readonly workerId: string;
  readonly version: string;
  readonly rail: FiatRail;
  readonly realm: "sandbox" | "live";
  readonly providerAccount: string;
  readonly fundingRef: string;
  readonly destinationRef: string;
}

export type VerifiedFiatDestinations = (input: {
  workerId: string;
  rail: FiatRail;
}) => VerifiedFiatDestination | null;

export interface FiatPayoutClaim extends VerifiedFiatDestination {
  readonly taskId: string;
  readonly proofId: string;
  readonly amountCents: number;
  readonly currency: "usd";
  readonly correlation: string;
}

export type FiatPayoutReadback =
  | { kind: "unknown" }
  | { kind: "settled"; claim: FiatPayoutClaim; externalRef: string };

export type FiatPayoutOutcome = FiatPayoutReadback
  | { kind: "no_effect"; claim: FiatPayoutClaim; externalRef: string };

export interface FiatPayoutTransport {
  dispatch(claim: FiatPayoutClaim): Promise<FiatPayoutOutcome>;
  lookup(claim: FiatPayoutClaim): Promise<FiatPayoutReadback>;
}

export type FiatPayoutState =
  | { kind: "blocked"; reason: string }
  | { kind: "pending"; task: MarketingTask }
  | { kind: "paid"; task: MarketingTask; entry: BudgetEntry; campaign: Campaign };

export type FiatPayoutAdmission = FiatPayoutState | { kind: "dispatch"; claim: FiatPayoutClaim };

export const FIAT_CORRELATION_PREFIX = "fiat-task:";

export function sameFiatPayoutClaim(a: FiatPayoutClaim, b: FiatPayoutClaim): boolean {
  return a.taskId === b.taskId && a.proofId === b.proofId && a.workerId === b.workerId &&
    a.version === b.version && a.rail === b.rail && a.realm === b.realm &&
    a.providerAccount === b.providerAccount && a.fundingRef === b.fundingRef &&
    a.destinationRef === b.destinationRef && a.amountCents === b.amountCents &&
    a.currency === b.currency && a.correlation === b.correlation;
}
