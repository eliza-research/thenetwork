import { describe, expect, test } from "vitest";
import { SimulatedExternalProvider } from "../src/external-recs/simulated.ts";

describe("plat-simulated-fetchlog-alias", () => {
  test("plat-simulated-fetchlog-alias", async () => {
    const provider = new SimulatedExternalProvider();
    const query = { city: "nyc", kind: "ExtPublicEvent", domain: "friendship", publicTags: ["music"] } as never;
    await provider.fetchCandidates(query, { clock: { now: () => 0 } } as never);
    (query as { publicTags: string[] }).publicTags.push("changed");
    expect(provider.fetchLog[0]?.publicTags).toEqual(["music"]);
  });
});
