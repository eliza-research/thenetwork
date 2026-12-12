import { describe, expect, it } from "vitest";
import { preparedEngine } from "../src/tick-engine.ts";

function setup(changed: string) {
  const version = (id: string) => (id === changed ? "v2" : "v1");
  const snapshot = { generatedAt: 0, members: [], proposals: [], events: [], currentEvidence: () => ({}) };
  const request = { currentVersions: () => ({ member: version, group: version }), members: [{ memberId: "m1", personaId: "p1", version: "v1" }, { memberId: "m2", personaId: "p2", version: "v1" }, { memberId: "via1", personaId: "p3", version: "v1" }], groups: [], proposals: [], events: [] };
  const engine = async () => ({ proposals: [{ participants: ["m1", "m2"], alternates: [], via: "via1", version: "v1" }], groups: [], events: [], runLog: { proposals: 1 } });
  return preparedEngine(snapshot as never, request as never, engine as never);
}

describe("prepared proposal via owner", () => {
  it("drops a proposal whose via connector changed during the run", async () => {
    expect((await setup("via1")).proposals).toEqual([]);
  });

  it("drops a proposal whose via connector was removed", async () => {
    const snapshot = { generatedAt: 0, members: [], proposals: [], events: [], currentEvidence: () => ({}) };
    const request = { currentVersions: () => ({ member: (id: string) => (id === "via1" ? undefined : "v1"), group: () => "v1" }), members: [{ memberId: "m1", personaId: "p1", version: "v1" }, { memberId: "m2", personaId: "p2", version: "v1" }, { memberId: "via1", personaId: "p3", version: "v1" }], groups: [], proposals: [], events: [] };
    const engine = async () => ({ proposals: [{ participants: ["m1", "m2"], alternates: [], via: "via1", version: "v1" }], groups: [], events: [], runLog: {} });
    expect((await preparedEngine(snapshot as never, request as never, engine as never)).proposals).toEqual([]);
  });

  it("keeps a proposal whose via connector is unchanged", async () => {
    expect((await setup("nobody")).proposals).toHaveLength(1);
  });
});
