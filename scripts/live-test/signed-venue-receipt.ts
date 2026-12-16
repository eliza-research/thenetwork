import { Option, Schema } from "effect";
import { DEFAULT_MODEL } from "../../packages/core/src/llm.ts";
import { LAUNCH_CITIES } from "../../packages/core/src/types.ts";

export const SIGNED_VENUE_CASE_ID = "LT-CORE-06";
export const SIGNED_VENUE_LIMIT_FILE = "packages/network/test/venue-swap-notice-claim.integration.test.ts";
export const SIGNED_VENUE_LIMIT_TEST = "a private venue objection pauses on the third signed objection";

const positiveCount = Schema.Int.check(Schema.isGreaterThan(0));
const liveVenueReceipt = Schema.Struct({
  signedBookingVerified: Schema.Literal(true),
  signedClearWinnerVerified: Schema.Literal(true),
  verifiedCities: Schema.Array(Schema.Literals(LAUNCH_CITIES)),
  providerStatuses: Schema.Array(Schema.Literal(200)),
  provider: Schema.Literal("surplus"),
  model: Schema.Literal(DEFAULT_MODEL),
  requests: Schema.Literal(LAUNCH_CITIES.length),
  fallbacks: Schema.Literal(0),
  promptTokens: positiveCount,
  completionTokens: positiveCount,
  costMicro: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  liveRunFinishedAt: Schema.String,
  sourceReceiptSha256: Schema.optional(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
});

export type SignedVenueLiveReceipt = typeof liveVenueReceipt.Type;

/** The producer stamps `new Date().toISOString()`; a bare year, a prose date, or a day that
 * does not exist (Date.parse rolls 2026-02-30 into March) is not that stamp. */
function isIsoTimestamp(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!m) return false;
  const [year, month, day, hour, minute, second] = m.slice(1).map(Number);
  if (hour > 23 || minute > 59 || second > 59) return false;
  const date = new Date(Date.UTC(2000, month - 1, day));
  date.setUTCFullYear(year);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    && Number.isFinite(Date.parse(value));
}

export function readSignedVenueLiveReceipt(value: unknown): SignedVenueLiveReceipt | undefined {
  const receipt = Schema.decodeUnknownOption(liveVenueReceipt)(value);
  if (Option.isNone(receipt)) return undefined;
  const { verifiedCities, providerStatuses, liveRunFinishedAt } = receipt.value;
  return verifiedCities.length === LAUNCH_CITIES.length && LAUNCH_CITIES.every(city => verifiedCities.includes(city)) &&
    providerStatuses.length === LAUNCH_CITIES.length && isIsoTimestamp(liveRunFinishedAt)
    ? receipt.value : undefined;
}
