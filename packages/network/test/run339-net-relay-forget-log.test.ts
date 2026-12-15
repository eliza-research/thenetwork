import { describe, expect, test } from "vitest";
import { RelayDesk } from "../src/relay.ts";

describe("net-relay-forget-log", () => {
  test("net-relay-forget-log", () => {
    const desk = new RelayDesk({} as never);
    desk.importState({ threads: [], swaps: [], log: [{ itemId: "i1", opportunityId: "o1", app: "ntwrk", kind: "text", from: "a", to: "b", at: 1, decision: "pass", reasons: [], photoCount: 0, contactShared: false, ageSignal: false, policy: "p" }, { itemId: "i2", opportunityId: "o1", app: "ntwrk", kind: "text", from: "c", to: "d", at: 2, decision: "pass", reasons: [], photoCount: 0, contactShared: false, ageSignal: false, policy: "p" }] } as never);
    desk.forget("a" as never);
    expect(desk.records().map(r => r.itemId)).toEqual(["i2"]);
    const desk2 = new RelayDesk({} as never); desk2.importState({ threads: [{ id: "t1", app: "ntwrk", members: ["a", "b"], openedAt: 1, messages: [] }, { id: "t2", app: "ntwrk", members: ["c", "d"], openedAt: 2, messages: [] }], swaps: [], log: [] } as never); desk2.forget("a" as never); expect(desk2.exportState().threads.map(t => t.id)).toEqual(["t2"]);
  });
});
