import { describe, expect, it } from "vitest";
import { ChaosEngine } from "@vibestack/thenetwork/chaos.ts";
import type { ServiceContext } from "@vibestack/thenetwork/http-helpers.ts";
import { handleApolloRequest } from "@vibestack/thenetwork/services/apollo.ts";
import { MockStateRegistry } from "@vibestack/thenetwork/state.ts";

async function bulkMatch(creditsUsed: number, body: Record<string, unknown>) {
  const registry = new MockStateRegistry({ seed: 42 });
  const state = registry.session("default");
  state.apollo.creditsUsed = creditsUsed;
  const ctx = { registry, state, chaos: new ChaosEngine(), webhooks: {}, baseUrl: "http://mock" } as unknown as ServiceContext;
  const req = new Request("http://mock/ops/apollo/v1/people/bulk_match", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "test-key" },
    body: JSON.stringify(body),
  });
  const result = await handleApolloRequest(ctx, req, new URL(req.url));
  const json = (await result!.response.json()) as Record<string, unknown>;
  return { status: result!.response.status, json, state };
}

describe("apollo bulk_match credit accounting", () => {
  it("rejects a phone-reveal match that would exceed the credit limit, like single match", async () => {
    const { status, json, state } = await bulkMatch(4999, {
      details: [{ id: "ap_nyc_01" }],
      reveal_phone_number: true,
    });
    expect(status).toBe(402);
    expect(json.code).toBe("INSUFFICIENT_CREDITS");
    expect(state.apollo.creditsUsed).toBe(4999);
  });

  it("reports credits_consumed and unique records for duplicate phone-reveal matches", async () => {
    const { status, json, state } = await bulkMatch(0, {
      details: [{ id: "ap_nyc_01" }, { id: "ap_nyc_01" }],
      reveal_phone_number: true,
    });
    expect(status).toBe(200);
    expect(state.apollo.creditsUsed).toBe(4);
    expect(json.credits_consumed).toBe(4);
    expect(json.unique_enriched_records).toBe(1);
    expect(json.missing_records).toBe(0);
  });
});
