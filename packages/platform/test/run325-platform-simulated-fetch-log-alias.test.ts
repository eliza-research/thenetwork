import { describe, expect, test } from "vitest";
import { SimulatedExternalProvider } from "../src/external-recs/simulated.ts";

describe("platform-simulated-fetch-log-alias", () => {
  test("platform-simulated-fetch-log-alias", async () => {
    const provider = new SimulatedExternalProvider(); const query = { city: "nyc", kind: "ExtPublicEvent", domain: "friendship", category: "events", audienceCeiling: "AudienceAdult18", publicTags: ["chess"], limit: 5 } as never; const ctx = { clock: { now: () => 1000 } } as never; await provider.fetchCandidates(query, ctx); (query as { publicTags: string[] }).publicTags.push("mutated"); expect(provider.fetchLog[0]?.publicTags).toEqual(["chess"]);
    expect(provider.fetchCalls).toBe(1);
  });
});
