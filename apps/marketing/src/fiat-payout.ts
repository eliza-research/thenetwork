import { isDeployedEnvironment, isLoopbackHttpUrl } from "./compliance-runtime.ts";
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

export interface LiveFiatPayoutTransportOptions {
  env: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
  stripeBaseUrl?: string;
  tremendousBaseUrl?: string;
  timeoutMs?: number;
}

const DEFAULT_LIVE_FIAT_TIMEOUT_MS = 15_000;
const MAX_TRACKED_CORRELATIONS = 2_000;
const MAX_STRIPE_LOOKUP_PAGES = 100;
const STRIPE_API_ORIGIN = "https://api.stripe.com";
const TREMENDOUS_API_ORIGINS = ["https://api.tremendous.com", "https://testflight.tremendous.com"];

function resolveFiatBaseUrl(
  override: string | undefined,
  providerOrigins: readonly string[],
  env: Record<string, string | undefined>,
  envName: string,
): string | undefined {
  const trimmed = override?.trim();
  if (!trimmed) return undefined;
  const cleaned = trimmed.replace(/\/+$/, "");
  let parsed: URL | null;
  try {
    parsed = new URL(cleaned);
  } catch {
    parsed = null;
  }
  if (
    parsed &&
    !parsed.username &&
    !parsed.password &&
    !parsed.search &&
    !parsed.hash &&
    providerOrigins.includes(parsed.origin) &&
    parsed.pathname === "/"
  ) {
    return parsed.origin;
  }
  if (parsed && !parsed.username && !parsed.password && !parsed.search && !parsed.hash &&
    !isDeployedEnvironment(env) && isLoopbackHttpUrl(cleaned)) {
    return cleaned;
  }
  throw new Error(
    `${envName} must be ${providerOrigins.join(" or ")} or a loopback URL in dev/test.`,
  );
}

function classifyLiveHttpFailure(claim: FiatPayoutClaim, status: number): FiatPayoutOutcome {
  if (status >= 400 && status < 500 && status !== 408) {
    return {
      kind: "no_effect",
      claim,
      externalRef: `rejected:${claim.rail}:http_${status}`,
    };
  }
  return { kind: "unknown" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripeTransferMatches(value: unknown, claim: FiatPayoutClaim): value is Record<string, unknown> {
  return isRecord(value) && isRecord(value.metadata) && value.metadata.correlation === claim.correlation;
}

function stripeTransferOutcome(value: unknown, claim: FiatPayoutClaim): FiatPayoutOutcome {
  if (
    !stripeTransferMatches(value, claim) ||
    typeof value.id !== "string" || !value.id.trim() ||
    value.destination !== claim.destinationRef ||
    value.currency !== claim.currency ||
    value.amount !== claim.amountCents
  ) return { kind: "unknown" };
  if (value.reversed === true && value.amount_reversed === claim.amountCents) {
    return { kind: "no_effect", claim, externalRef: "rejected:fiat_stripe:transfer_reversed" };
  }
  if (value.reversed !== false || value.amount_reversed !== 0) return { kind: "unknown" };
  return { kind: "settled", claim, externalRef: value.id.trim() };
}

function tremendousOrderOutcome(value: unknown, claim: FiatPayoutClaim): FiatPayoutOutcome {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" || !value.id.trim() ||
    value.external_id !== claim.correlation
  ) return { kind: "unknown" };
  if (value.status === "FAILED" || value.status === "CANCELLED") {
    return {
      kind: "no_effect",
      claim,
      externalRef: `rejected:fiat_tremendous:order_${value.status.toLowerCase()}`,
    };
  }
  if (value.status !== "EXECUTED" || !Array.isArray(value.rewards) || value.rewards.length !== 1) {
    return { kind: "unknown" };
  }
  const reward: unknown = value.rewards[0];
  if (!isRecord(reward) || !isRecord(reward.value) || !isRecord(reward.recipient)) {
    return { kind: "unknown" };
  }
  const denomination = reward.value.denomination;
  if (
    typeof denomination !== "number" || !Number.isFinite(denomination) ||
    Math.round(denomination * 100) !== claim.amountCents ||
    reward.value.currency_code !== claim.currency.toUpperCase() ||
    reward.recipient.email !== claim.destinationRef
  ) return { kind: "unknown" };
  return { kind: "settled", claim, externalRef: value.id.trim() };
}

/**
 * Live fiat payout transport for Stripe Transfers and Tremendous Orders.
 * Uses idempotency keys on every dispatch and provider readback on lookup so
 * in-doubt payouts can be reconciled safely across restarts.
 */
export function createLiveFiatPayoutTransport(
  opts: LiveFiatPayoutTransportOptions,
): FiatPayoutTransport {
  const fetchFn = opts.fetchFn ?? fetch;
  const stripeKey = opts.env.STRIPE_SECRET_KEY?.trim() ?? "";
  const tremendousKey = opts.env.TREMENDOUS_API_KEY?.trim() ?? "";
  const stripeBase =
    resolveFiatBaseUrl(
      opts.stripeBaseUrl ?? opts.env.STRIPE_API_BASE_URL,
      [STRIPE_API_ORIGIN],
      opts.env,
      "STRIPE_API_BASE_URL",
    ) ?? STRIPE_API_ORIGIN;
  const explicitTremendousBase =
    resolveFiatBaseUrl(
      opts.tremendousBaseUrl ?? opts.env.TREMENDOUS_API_BASE_URL,
      TREMENDOUS_API_ORIGINS,
      opts.env,
      "TREMENDOUS_API_BASE_URL",
    ) ?? "";
  const resolveTremendousBase = (claim: FiatPayoutClaim): string => {
    if (explicitTremendousBase) return explicitTremendousBase;
    const isSandbox =
      claim.realm === "sandbox" ||
      opts.env.TREMENDOUS_ENV?.trim().toLowerCase() === "sandbox" ||
      tremendousKey.startsWith("TEST_");
    return isSandbox ? "https://testflight.tremendous.com" : "https://api.tremendous.com";
  };
  const tremendousCampaignId = opts.env.TREMENDOUS_CAMPAIGN_ID?.trim() || "";
  const tremendousProductsEnv = (opts.env.TREMENDOUS_PRODUCTS ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const tremendousProducts =
    tremendousProductsEnv.length > 0 ? tremendousProductsEnv : ["Q24BD9EZ332JT"];
  const timeoutMs = opts.timeoutMs ?? DEFAULT_LIVE_FIAT_TIMEOUT_MS;
  const settledByCorrelation = new Map<string, string>();

  const rememberSettled = (correlation: string, ref: string): void => {
    if (settledByCorrelation.size >= MAX_TRACKED_CORRELATIONS) {
      const oldest = settledByCorrelation.keys().next().value;
      if (oldest !== undefined) settledByCorrelation.delete(oldest);
    }
    settledByCorrelation.set(correlation, ref);
  };

  const transport: FiatPayoutTransport = {
    async dispatch(claim: FiatPayoutClaim): Promise<FiatPayoutOutcome> {
      const existing = settledByCorrelation.get(claim.correlation);
      if (existing) {
        return transport.lookup(claim);
      }

      if (claim.rail === "fiat_tremendous") {
        if (!tremendousKey) {
          return {
            kind: "no_effect",
            claim,
            externalRef: "rejected:fiat_tremendous:missing_credentials",
          };
        }
        let res: Response;
        try {
          res = await fetchFn(`${resolveTremendousBase(claim)}/api/v2/orders`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${tremendousKey}`,
              "idempotency-key": claim.correlation,
            },
            body: JSON.stringify({
              external_id: claim.correlation,
              payment: { funding_source_id: claim.fundingRef },
              reward: {
                value: { denomination: Number((claim.amountCents / 100).toFixed(2)), currency_code: "USD" },
                delivery: { method: "EMAIL" },
                recipient: { email: claim.destinationRef, name: claim.workerId },
                ...(tremendousCampaignId
                  ? { campaign_id: tremendousCampaignId }
                  : { products: tremendousProducts }),
              },
            }),
            redirect: "error",
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch {
          return { kind: "unknown" };
        }
        if (!res.ok) return classifyLiveHttpFailure(claim, res.status);
        const body: unknown = await res.json().catch(() => null);
        const outcome = tremendousOrderOutcome(isRecord(body) && isRecord(body.order) ? body.order : body, claim);
        if (outcome.kind === "settled") rememberSettled(claim.correlation, outcome.externalRef);
        return outcome;
      }

      if (!stripeKey) {
        return {
          kind: "no_effect",
          claim,
          externalRef: "rejected:fiat_stripe:missing_credentials",
        };
      }
      const form = new URLSearchParams({
        amount: String(claim.amountCents),
        currency: claim.currency,
        destination: claim.destinationRef,
        transfer_group: claim.taskId,
        "metadata[taskId]": claim.taskId,
        "metadata[proofId]": claim.proofId,
        "metadata[workerId]": claim.workerId,
        "metadata[correlation]": claim.correlation,
      });
      let res: Response;
      try {
        res = await fetchFn(`${stripeBase}/v1/transfers`, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            authorization: `Bearer ${stripeKey}`,
            "idempotency-key": claim.correlation,
          },
          body: form.toString(),
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        return { kind: "unknown" };
      }
      if (!res.ok) return classifyLiveHttpFailure(claim, res.status);
      const outcome = stripeTransferOutcome(await res.json().catch(() => null), claim);
      if (outcome.kind === "settled") rememberSettled(claim.correlation, outcome.externalRef);
      return outcome;
    },

    async lookup(claim: FiatPayoutClaim): Promise<FiatPayoutReadback> {
      const cached = settledByCorrelation.get(claim.correlation);
      if (claim.rail === "fiat_tremendous") {
        if (!tremendousKey) return { kind: "unknown" };
        let res: Response;
        try {
          res = await fetchFn(
            `${resolveTremendousBase(claim)}/api/v2/orders?external_id=${encodeURIComponent(claim.correlation)}`,
            {
              method: "GET",
              headers: { authorization: `Bearer ${tremendousKey}` },
              redirect: "error",
              signal: AbortSignal.timeout(timeoutMs),
            },
          );
        } catch {
          return { kind: "unknown" };
        }
        if (!res.ok) return { kind: "unknown" };
        const body: unknown = await res.json().catch(() => null);
        if (!isRecord(body) || !Array.isArray(body.orders)) return { kind: "unknown" };
        const matches = body.orders.filter(
          (item: unknown) => isRecord(item) && item.external_id === claim.correlation,
        );
        if (matches.length !== 1) return { kind: "unknown" };
        const outcome = tremendousOrderOutcome(matches[0], claim);
        if (outcome.kind !== "settled" || (cached && cached !== outcome.externalRef)) return { kind: "unknown" };
        rememberSettled(claim.correlation, outcome.externalRef);
        return outcome;
      }

      if (!stripeKey) return { kind: "unknown" };
      const matches: unknown[] = [];
      let startingAfter: string | undefined;
      for (let page = 0; page < MAX_STRIPE_LOOKUP_PAGES; page += 1) {
        const params = new URLSearchParams({
          transfer_group: claim.taskId,
          limit: "100",
          ...(startingAfter ? { starting_after: startingAfter } : {}),
        });
        let res: Response;
        try {
          res = await fetchFn(`${stripeBase}/v1/transfers?${params.toString()}`, {
            method: "GET",
            headers: { authorization: `Bearer ${stripeKey}` },
            redirect: "error",
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch {
          return { kind: "unknown" };
        }
        if (!res.ok) return { kind: "unknown" };
        const body: unknown = await res.json().catch(() => null);
        if (!isRecord(body) || !Array.isArray(body.data)) return { kind: "unknown" };
        if (body.has_more !== undefined && typeof body.has_more !== "boolean") {
          return { kind: "unknown" };
        }
        for (const item of body.data) {
          if (stripeTransferMatches(item, claim)) matches.push(item);
        }
        if (matches.length > 1) return { kind: "unknown" };
        if (body.has_more !== true) {
          if (matches.length !== 1) return { kind: "unknown" };
          const outcome = stripeTransferOutcome(matches[0], claim);
          if (outcome.kind !== "settled" || (cached && cached !== outcome.externalRef)) return { kind: "unknown" };
          rememberSettled(claim.correlation, outcome.externalRef);
          return outcome;
        }
        const last: unknown = body.data[body.data.length - 1];
        if (!isRecord(last) || typeof last.id !== "string" || !last.id.trim() || last.id === startingAfter) {
          return { kind: "unknown" };
        }
        startingAfter = last.id;
      }
      return { kind: "unknown" };
    },
  };
  return transport;
}
