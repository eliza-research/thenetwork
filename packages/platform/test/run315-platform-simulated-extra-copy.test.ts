import { describe, expect, test } from "vitest";
import { SimulatedExternalProvider } from "../src/external-recs/simulated.ts";

describe("platform-simulated-extra-copy", () => {
  test("platform-simulated-extra-copy", () => {
    const extra = [{ id: "x1", kind: "ExtPublicEvent", domain: "friendship", title: "Chess", summary: "s", url: "https://example.com" }] as never[];
    const p = new SimulatedExternalProvider({ extraCandidates: extra as never });
    (extra[0] as { title: string }).title = "Changed";
    const r = await p.fetchCandidates({ city: "nyc", kind: "ExtPublicEvent", domain: "friendship", publicTags: [] } as never, { clock: { now: () => 0 } } as never);
    expect(r.candidates.find(cand => cand.id === "x1")?.title).toBe("Chess");
  });
});
