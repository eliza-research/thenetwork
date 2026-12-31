import { describe, expect, test } from "vitest";
import { ALL_SEED_VENUES, SimClock } from "../../core/src/index.ts";
import { YelpMcpVenueProvider } from "../src/venue-provider.ts";

const nowMs = Date.parse("2026-12-14T00:00:00Z");

async function signalsFor(text: string) {
  const provider = new YelpMcpVenueProvider({
    env: { PLATFORM_ENV: "production", YELP_MCP_URL: "https://yelp-mcp.example.com/mcp" },
    clock: new SimClock(nowMs),
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string };
      if (body.method === "initialize") {
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: {} } });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: { content: [{ type: "text", text }] },
      });
    },
  });
  return provider.getVenueTiebreakSignals(ALL_SEED_VENUES[0]!);
}

describe("Yelp MCP dietary text signals respect negation", () => {
  test("negated dietary claims do not set friendly flags", async () => {
    const sig = await signalsFor(
      "A non-vegetarian, non-vegan, non-halal steakhouse; not gluten-free.",
    );
    expect(sig?.servesVegetarian).toBeUndefined();
    expect(sig?.servesVegan).toBeUndefined();
    expect(sig?.halalFriendly).toBeUndefined();
    expect(sig?.glutenFreeFriendly).toBeUndefined();
  });

  test("'no longer' and 'not' forms are also negations", async () => {
    const sig = await signalsFor(
      "No longer halal and no longer gluten free; not vegetarian-friendly, never vegan.",
    );
    expect(sig?.servesVegetarian).toBeUndefined();
    expect(sig?.servesVegan).toBeUndefined();
    expect(sig?.halalFriendly).toBeUndefined();
    expect(sig?.glutenFreeFriendly).toBeUndefined();
  });

  test("positive dietary claims still set friendly flags", async () => {
    const sig = await signalsFor(
      "Vegetarian and vegan options, halal kitchen, gluten-free menu.",
    );
    expect(sig?.servesVegetarian).toBe(true);
    expect(sig?.servesVegan).toBe(true);
    expect(sig?.halalFriendly).toBe(true);
    expect(sig?.glutenFreeFriendly).toBe(true);
  });
});
