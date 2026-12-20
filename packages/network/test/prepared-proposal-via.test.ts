import { describe, expect, it } from "vitest";
import { preparedEngine } from "../src/tick-engine.ts";

const request = (members: unknown[]) => ({
  key: "run-1",
  input: { now: 1_000, members, exposureDebt: {} },
  config: {},
  deps: {},
}) as never;

const result = {
  proposals: [{ participants: ["m1", "m2"], alternates: [], via: "via1" }],
  asks: [],
  runLog: { emptyStates: [], exposureDebt: {} },
} as never;

const members = [{ id: "m1" }, { id: "m2" }, { id: "via1" }];

describe("prepared proposal via owner", () => {
  it("drops a proposal whose via connector changed during the run", async () => {
    const step = preparedEngine({ request: request(members), result });
    const committed = await step(request([{ id: "m1" }, { id: "m2" }, { id: "via1", paused: true }]));
    expect(committed.proposals).toEqual([]);
  });

  it("drops a proposal whose via connector was removed", async () => {
    const step = preparedEngine({ request: request(members), result });
    const committed = await step(request([{ id: "m1" }, { id: "m2" }]));
    expect(committed.proposals).toEqual([]);
  });

  it("keeps a proposal whose via connector is unchanged", async () => {
    const step = preparedEngine({ request: request(members), result });
    const committed = await step(request(members));
    expect(committed.proposals).toHaveLength(1);
  });
});
