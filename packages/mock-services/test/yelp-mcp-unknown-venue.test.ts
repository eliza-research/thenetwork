import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

async function callTiebreak(
  mock: MockServicesServer,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, any> }> {
  const res = await fetch(`${mock.url}/mcp/yelp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

describe("Yelp MCP tiebreak refuses an unknown venue instead of inventing signals", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    const clock = new SimClock(Date.UTC(2026, 10, 1, 14, 0, 0));
    mock = await startMockServices({ port: 0, clock, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) }),
    });
  });

  it("returns a JSON-RPC error for an unknown yelpId", async () => {
    const { status, json } = await callTiebreak(mock, "yelp_venue_tiebreak", { yelpId: "yelp_nope_99" });
    expect(status).toBe(200);
    expect(json.error).toMatchObject({ code: -32602 });
    expect(String(json.error.message)).toContain("yelp_nope_99");
    expect(json.result).toBeUndefined();
  });

  it("returns a JSON-RPC error for an unknown venueId", async () => {
    const { status, json } = await callTiebreak(mock, "yelp_venue_tiebreak", { venueId: "gp_nope_99" });
    expect(status).toBe(200);
    expect(json.error).toMatchObject({ code: -32602 });
    expect(String(json.error.message)).toContain("gp_nope_99");
    expect(json.result).toBeUndefined();
  });

  it("returns a JSON-RPC error for an unknown name", async () => {
    const { status, json } = await callTiebreak(mock, "yelp_venue_tiebreak", { name: "Zzzzqqq Nonexistent" });
    expect(status).toBe(200);
    expect(json.error).toMatchObject({ code: -32602 });
    expect(json.result).toBeUndefined();
  });

  it("still returns the venue's real signals for a known venueId", async () => {
    const { status, json } = await callTiebreak(mock, "yelp_venue_tiebreak", {
      venueId: "gp_nyc_bleecker_roasters",
    });
    expect(status).toBe(200);
    expect(json.error).toBeUndefined();
    expect(json.result.structuredContent).toMatchObject({
      noiseLevel: "conversational",
      rating: 4.6,
      reviewCount: 412,
    });
  });

  it("keeps the default signals when no venue identifier is supplied", async () => {
    const { status, json } = await callTiebreak(mock, "yelp_venue_tiebreak", {});
    expect(status).toBe(200);
    expect(json.error).toBeUndefined();
    expect(json.result.structuredContent).toMatchObject({ rating: 4.3, reviewCount: 120 });
  });

  it("leaves yelp_agent unchanged for a query that matches no venue", async () => {
    const { status, json } = await callTiebreak(mock, "yelp_agent", {
      natural_language_query: "zzzzqqq nonexistent venue",
    });
    expect(status).toBe(200);
    expect(json.error).toBeUndefined();
    expect(json.result.structuredContent).toMatchObject({ rating: 4.3, reviewCount: 120 });
  });
});
