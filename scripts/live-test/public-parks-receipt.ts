import { Option, Schema } from "effect";
import { publicEventScanRowLimit } from "../../packages/core/src/generated/publicEventCatalog.ts";
import { maxSoloEventOptions } from "../../packages/core/src/generated/soloConcierge.ts";

export const PUBLIC_PARKS_CASE_ID = "LT-EXT-07";
export const PUBLIC_PARKS_TESTS = {
  "packages/network/test/service.test.ts": ["publishes public Parks events and checks matching through dispatch (current)"],
  "packages/network/test/shared-agent.integration.test.ts": ["signed solo concierge offers current public listings without recruiting another member"],
} as const;

const publishedRows = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: publicEventScanRowLimit - 1 }));
const soloEventCount = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: maxSoloEventOptions }));
const readStagedPublicParksReceipt = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  caseId: Schema.Literal(PUBLIC_PARKS_CASE_ID),
  environment: Schema.Literal("staging"),
  backendRevision: Schema.String.check(Schema.isPattern(/^(?!0{40}$)[0-9a-f]{40}$/)),
  privateReceiptSha256: Schema.String.check(Schema.isPattern(/^(?!0{64}$)[0-9a-f]{64}$/)),
  ingest: Schema.Struct({
    source: Schema.Literal("nyc-parks"),
    httpStatus: Schema.Literal(200),
    rawRows: publishedRows,
    publishedRows,
    officialLinksOnly: Schema.Literal(true),
    youthRows: Schema.Literal(0),
    onlineRows: Schema.Literal(0),
    sameClockReplayPublished: Schema.Literal(false),
    sameClockReplayRows: Schema.Literal(0),
  }),
  concierge: Schema.Struct({
    signedTurns: Schema.Literal(true),
    nycAdultOfficialLinks: soloEventCount,
    nycTeenAge: Schema.Literal(15),
    nycTeenOfficialLinks: soloEventCount,
    teenLinksAllAgesOnly: Schema.Literal(true),
    chicagoCuratedFallback: Schema.Literal(true),
    miamiCuratedFallback: Schema.Literal(true),
    noMatchingOrBooking: Schema.Literal(true),
  }),
})), { onExcessProperty: "error" });

export function stagedPublicParksReceipt(notes: string): string | undefined {
  const receipt = readStagedPublicParksReceipt(notes);
  if (Option.isNone(receipt) || receipt.value.ingest.publishedRows > receipt.value.ingest.rawRows) return undefined;
  return JSON.stringify(receipt.value);
}
