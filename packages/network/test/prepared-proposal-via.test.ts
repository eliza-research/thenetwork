import { describe, expect, it } from "vitest";
import { preparedEngine } from "../src/tick-engine.ts";

const members = [
  { memberId: "m1", personaId: "p1", version: "v1" },
  { memberId: "m2", personaId: "p2", version: "v1" },
  { memberId: "via1", personaId: "p3", version: "v1" },
];
const snapshot = {
  generatedAt: 0,
  members: [],
  proposals: [],
  events: [],
  currentEvidence: () => ({}),
};
const engine = async () => ({
  proposals: [{ participants: ["m1", "m2"], alternates: [], via: "via1", version: "v1" }],
  groups: [],
  events: [],
  runLog: { proposals: 1 },
});

function setup(memberVersion: (id: string) => string | undefined) {
  const request = {
    currentVersions: () => ({ member: memberVersion, group: () => "v1" }),
    members,
    groups: [],
    proposals: [],
    events: [],
  };
  return preparedEngine(snapshot as never, request as never, engine as never);
}

describe("prepared proposal via owner", () => {
  it("drops a proposal whose via connector changed during the run", async () => {
    const result = await setup((id) => (id === "via1" ? "v2" : "v1"));
    expect(result.proposals).toEqual([]);
  });

  it("drops a proposal whose via connector was removed", async () => {
    const result = await setup((id) => (id === "via1" ? undefined : "v1"));
    expect(result.proposals).toEqual([]);
  });

  it("keeps a proposal whose via connector is unchanged", async () => {
    const result = await setup(() => "v1");
    expect(result.proposals).toHaveLength(1);
  });
});
