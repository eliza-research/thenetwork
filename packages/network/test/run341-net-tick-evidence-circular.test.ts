import { describe, expect, test } from "vitest";
import { preparedEngine } from "../src/tick-engine.ts";

describe("net-tick-evidence-circular", () => {
  test("net-tick-evidence-circular", async () => {
    const circular: Record<string, unknown> = { id: "a" }; circular.self = circular;
    const input = { members: [{ id: "a" }], facets: [circular], intents: [], presence: [], edges: [], recentProposals: [], events: [], safetyHolds: [], feedback: [], interactions: [], idAliases: {}, now: 1000 };
    const result = { proposals: [], asks: [], runLog: { exposureDebt: {}, emptyStates: [] } };
    const step = preparedEngine({ request: { key: "k", input, config: {}, deps: {} }, result } as never);
    const out = await step({ key: "k", input, config: {}, deps: {} } as never);
    expect(out.proposals).toEqual([]);
    const dated = { ...input, facets: [{ id: "a", when: new Date(0), n: 10n }] };
    const plain = { ...input, facets: [{ id: "a", when: {}, n: 10n }] };
    const datedResult = { proposals: [{ participants: ["a"], alternates: [] }], asks: [], runLog: { exposureDebt: {}, emptyStates: [] } };
    const datedStep = preparedEngine({ request: { key: "k", input: dated, config: {}, deps: {} }, result: datedResult } as never);
    expect((await datedStep({ key: "k", input: dated, config: {}, deps: {} } as never)).proposals).toHaveLength(1);
    expect((await datedStep({ key: "k", input: plain, config: {}, deps: {} } as never)).proposals).toEqual([]);
  });
});
