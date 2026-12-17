import { describe, expect, it } from "vitest";
import { ChaosEngine } from "../src/chaos.ts";
import type { ServiceContext } from "../src/http-helpers.ts";
import { handleApolloRequest } from "../src/services/apollo.ts";
import { MockStateRegistry, type ApolloPersonRecord } from "../src/state.ts";

function person(id: string, emailStatus: ApolloPersonRecord["email_status"]): ApolloPersonRecord {
  const org = {
    id: `org_${id}`,
    name: "Zqxfilter Labs",
    primary_domain: "zqxfilter.example",
    website_url: "https://zqxfilter.example",
    industry: "Software",
    estimated_num_employees: 20,
    city: "New York",
    state: "NY",
    country: "United States",
  };
  return {
    id,
    first_name: "Zqxfilter",
    last_name: id,
    name: `Zqxfilter ${id}`,
    title: "Engineer",
    headline: "Engineer at Zqxfilter Labs",
    email: `${id}@zqxfilter.example`,
    email_status: emailStatus,
    linkedin_url: `https://www.linkedin.com/in/${id}`,
    city: "New York",
    state: "NY",
    country: "United States",
    organization_id: org.id,
    organization: org,
  };
}

async function search(body: Record<string, unknown>, query = "") {
  const registry = new MockStateRegistry({ seed: 42 });
  const state = registry.session("default");
  state.apollo.people.set("zqx_verified", person("zqx_verified", "verified"));
  state.apollo.people.set("zqx_unverified", person("zqx_unverified", "unverified"));
  state.apollo.people.set("zqx_unavailable", person("zqx_unavailable", "unavailable"));
  const ctx = { registry, state, chaos: new ChaosEngine(), webhooks: {}, baseUrl: "http://mock" } as unknown as ServiceContext;
  const req = new Request(`http://mock/ops/apollo/v1/mixed_people/search${query}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "test-key" },
    body: JSON.stringify({ q_keywords: "zqxfilter", per_page: 100, ...body }),
  });
  const result = await handleApolloRequest(ctx, req, new URL(req.url));
  const json = (await result!.response.json()) as {
    people: Array<{ id: string; email_status: string }>;
    pagination: { total_entries: number };
  };
  return { status: result!.response.status, json };
}

describe("apollo people search contact_email_status filter", () => {
  it("returns only verified people when contact_email_status is verified", async () => {
    const { status, json } = await search({ contact_email_status: ["verified"] });
    expect(status).toBe(200);
    expect(json.people.map((p) => p.id)).toEqual(["zqx_verified"]);
    expect(json.pagination.total_entries).toBe(1);
  });

  it("ORs multiple statuses and accepts the contact_email_status[] query form", async () => {
    const { status, json } = await search(
      {},
      "?contact_email_status[]=unverified&contact_email_status[]=unavailable",
    );
    expect(status).toBe(200);
    expect(json.people.map((p) => p.id)).toEqual(["zqx_unverified", "zqx_unavailable"]);
    expect(json.pagination.total_entries).toBe(2);
  });

  it("returns every match when no status filter is given", async () => {
    const { status, json } = await search({});
    expect(status).toBe(200);
    expect(json.people).toHaveLength(3);
    expect(json.pagination.total_entries).toBe(3);
  });
});
