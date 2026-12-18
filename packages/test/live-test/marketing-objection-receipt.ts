import { createHash } from "node:crypto";
import { Schema } from "effect";

export const MARKETING_OBJECTION_CASE_ID = "LT-MKT-03";
export const MARKETING_OBJECTION_TEST_NAME = "LT-MKT-03 fences each objection and handoff through authenticated Marketing ticks";
export const MARKETING_OBJECTION_OUTPUT = "LIVE_TEST_MARKETING_OBJECTION_WIRE_FILE";
export const MARKETING_OBJECTION_FIXTURE_REQUESTS = 8;

// Older checkpoints recorded just the repository-relative path.
const reportPath = "docs/results/2026-11-30-marketing-objection-handoff.md#live-surplus-run";
export const MARKETING_OBJECTION_LIVE_EVIDENCE =
  `https://github.com/eliza-research/thenetwork/blob/b9990672adc34f3b512d74ccf5d123976edfce02/${reportPath}`;
const reviewedDigest = "1f96d077f0a8f42a4303af0a43d3d3e2cdff22100510dc2ddb8df338c615687a";

const readWire = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));
const sha256 = (input: string): string => createHash("sha256").update(input).digest("hex");

export function marketingObjectionWireDigest(requests: readonly string[]): string {
  const rows = requests.map(request => {
    const { messages, prompt_cache_key, ...settings } = readWire(request);
    return JSON.stringify({
      messages: sha256(JSON.stringify(messages)),
      settings: sha256(JSON.stringify(settings)),
      cacheKey: prompt_cache_key === undefined ? null : sha256(JSON.stringify(prompt_cache_key)),
    });
  });
  return sha256(`${rows.join("\n")}\n`);
}

export function matchesMarketingObjectionEvidence(wireDigest: string, receipt: string): boolean {
  return wireDigest === reviewedDigest && (receipt === MARKETING_OBJECTION_LIVE_EVIDENCE || receipt === reportPath);
}
