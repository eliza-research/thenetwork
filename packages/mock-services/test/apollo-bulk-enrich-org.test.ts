import { describe, expect, it } from "vitest";
import { ChaosEngine } from "../src/chaos.ts";
import type { ServiceContext } from "../src/http-helpers.ts";
import { handleApolloRequest } from "../src/services/apollo.ts";
import { MockStateRegistry } from "../src/state.ts";

async function bulkEnrich(
  creditsUsed: number,
  body: Record<string, unknown>,
  query = "",
) {
  const registry = new MockStateRegistry({ seed: 42 });
  const state = registry.session("default");
  state.apollo.creditsUsed = creditsUsed;
  const ctx = { registry, state, chaos: new ChaosEngine(), webhooks: {}, baseUrl: "http://mock" } as unknown as ServiceContext;
  const req = new Request(`http://mock/ops/apollo/v1/organizations/bulk_enrich${query}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "test-key" },
    body: JSON.stringify(body),
  });
  const result = await handleApolloRequest(ctx, req, new URL(req.url));
  const json = (await result!.response.json()) as Record<string, unknown>;
  return { status: result!.response.status, json, state };
}

describe("apollo organizations bulk_enrich", () => {
  it("enriches up to ten companies from details, one credit each, null for no match", async () => {
    const { status, json, state } = await bulkEnrich(0, {
      details: [
        { domain: "bleeckerroasters.example" },
        { domain: "prospectbooks.example" },
        { name: "No Such Company Anywhere" },
      ],
    });
    expect(status).toBe(200);
    const organizations = json.organizations as Array<Record<string, unknown> | null>;
    expect(organizations).toHaveLength(3);
    expect(organizations[0]?.primary_domain).toBe("bleeckerroasters.example");
    expect(organizations[1]?.primary_domain).toBe("prospectbooks.example");
    expect(organizations[2]).toBeNull();
    expect(json.total_requested_enrichments).toBe(3);
    expect(json.unique_enriched_records).toBe(2);
    expect(json.missing_records).toBe(1);
    expect(json.credits_consumed).toBe(2);
    expect(state.apollo.creditsUsed).toBe(2);
  });

  it("accepts the domains[] query parameter and lets details take precedence over it", async () => {
    const queryOnly = await bulkEnrich(
      0,
      {},
      "?domains[]=bleeckerroasters.example&domains[]=prospectbooks.example",
    );
    expect(queryOnly.status).toBe(200);
    expect(queryOnly.json.total_requested_enrichments).toBe(2);
    expect(queryOnly.json.credits_consumed).toBe(2);

    const detailsWin = await bulkEnrich(
      0,
      { details: [{ domain: "prospectbooks.example" }] },
      "?domains[]=bleeckerroasters.example",
    );
    expect(detailsWin.status).toBe(200);
    expect(detailsWin.json.total_requested_enrichments).toBe(1);
    const organizations = detailsWin.json.organizations as Array<Record<string, unknown> | null>;
    expect(organizations[0]?.primary_domain).toBe("prospectbooks.example");
  });

  it("caps a call at ten companies and refuses to exceed the credit limit", async () => {
    const capped = await bulkEnrich(0, {
      details: Array.from({ length: 11 }, () => ({ domain: "bleeckerroasters.example" })),
    });
    expect(capped.status).toBe(200);
    expect(capped.json.total_requested_enrichments).toBe(11);
    expect(capped.json.organizations as unknown[]).toHaveLength(10);
    expect(capped.json.unique_enriched_records).toBe(1);
    expect(capped.json.missing_records).toBe(1);
    expect(capped.json.credits_consumed).toBe(10);

    const exhausted = await bulkEnrich(5000, {
      details: [{ domain: "bleeckerroasters.example" }],
    });
    expect(exhausted.status).toBe(402);
    expect(exhausted.json.code).toBe("INSUFFICIENT_CREDITS");
    expect(exhausted.state.apollo.creditsUsed).toBe(5000);
  });
});
