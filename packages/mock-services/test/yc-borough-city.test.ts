import { describe, expect, it } from "vitest";
import { ChaosEngine } from "../src/chaos.ts";
import type { ServiceContext } from "../src/http-helpers.ts";
import { handleYcRequest } from "../src/services/yc.ts";
import { MockStateRegistry } from "../src/state.ts";

async function cofounderCities(city: string): Promise<string[]> {
  const registry = new MockStateRegistry({ seed: 42 });
  const state = registry.session("default");
  const ctx = { registry, state, chaos: new ChaosEngine(), webhooks: {}, baseUrl: "http://mock" } as unknown as ServiceContext;
  const req = new Request(`http://mock/jobs/yc/cofounders?city=${encodeURIComponent(city)}&limit=50`);
  const result = await handleYcRequest(ctx, req, new URL(req.url));
  const json = (await result!.response.json()) as { cofounders: Array<{ city: string }> };
  return json.cofounders.map((c) => c.city);
}

describe("YC city filter borough spellings", () => {
  it("reads Queens, the Bronx and Staten Island as New York City", async () => {
    const nyc = await cofounderCities("NYC");
    expect(nyc.length).toBeGreaterThan(0);
    expect(nyc.every((c) => c === "nyc")).toBe(true);
    for (const borough of ["Queens", "Queens, NY", "the Bronx", "Bronx", "Staten Island"]) {
      expect(await cofounderCities(borough)).toEqual(nyc);
    }
    expect(await cofounderCities("Brooklyn")).toEqual(nyc);
    const unknown = await cofounderCities("Atlantis");
    expect(unknown.length).toBeGreaterThan(nyc.length);
  });
});
