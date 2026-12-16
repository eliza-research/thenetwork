import { Option, Schema } from "effect";

export const PROXY_ROTATION_CASE_ID = "LT-DEPLOY-02";
export const PROXY_ROTATION_TEST_FILE = "deploy/backend/proxy-rotation.integration.test.ts";
export const PROXY_ROTATION_TEST = "proxy rotation preserves all four local sites through overlap and retirement";

const PagesApp = Schema.Literals(["ntwrk", "slop", "peon", "friends"]);
const readStagedProxyRotationReceipt = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  environment: Schema.Literal("staging"),
  privateReceiptSha256: Schema.String.check(Schema.isPattern(/^(?!0{64}$)[0-9a-f]{64}$/)),
  overlap: Schema.Struct({
    previousPages: Schema.NonEmptyArray(PagesApp),
    currentPages: Schema.NonEmptyArray(PagesApp),
    apiAndMcpReachedAllSites: Schema.Literal(true),
    edgeRequiredResponses: Schema.Literal(0),
  }),
  afterRetirement: Schema.Struct({
    previousBindingRemoved: Schema.Literal(true),
    apiAndMcpReachedAllSites: Schema.Literal(true),
    edgeRequiredResponses: Schema.Literal(0),
  }),
})), { onExcessProperty: "error" });

export function stagedProxyRotationReceipt(notes: string): string | undefined {
  const result = readStagedProxyRotationReceipt(notes);
  if (Option.isNone(result)) return undefined;
  const apps = [...result.value.overlap.previousPages, ...result.value.overlap.currentPages];
  return apps.length === 4 && new Set(apps).size === 4 ? JSON.stringify(result.value) : undefined;
}
