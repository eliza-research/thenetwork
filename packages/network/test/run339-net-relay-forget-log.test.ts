import { describe, expect, test } from "vitest";
import { RelayDesk } from "../src/relay.ts";

describe("net-relay-forget-log", () => {
  test("net-relay-forget-log", () => {
    const desk = new RelayDesk({} as never);
    desk.importState({ threads: [], swaps: [], log: [{ itemId: "i1", opportunityId: "o1", app: "ntwrk", kind: "text", from: "a", to: "b", at: 1, decision: "pass", reasons: [], photoCount: 0, contactShared: false, ageSignal: false, policy: "p" }, { itemId: "i2", opportunityId: "o1", app: "ntwrk", kind: "text", from: "c", to: "d", at: 2, decision: "pass", reasons: [], photoCount: 0, contactShared: false, ageSignal: false, policy: "p" }] } as never);
    desk.forget("a" as never);
    expect(desk.records().map(r => r.itemId)).toEqual(["i2"]);
  });
});
