import { describe, expect, test } from "vitest";
import { relayRows } from "../src/store.ts";

describe("net-relay-rows-nan-savedat", () => {
  test("net-relay-rows-nan-savedat", () => {
    const state = { savedAt: NaN, relay: { threads: [], swaps: [], log: [{ itemId: "i1", opportunityId: "o1", kind: "text", from: "a", to: "b", at: 5000, decision: "pass", reasons: [], photoCount: 0, contactShared: false, ageSignal: false, policy: "p" }] } } as never;
    expect(relayRows(state, "ntwrk").records).toHaveLength(1);
    const fresh = { savedAt: 5000 + 3 * 86_400_000, relay: state.relay } as never;
    expect(relayRows(fresh, "ntwrk").records).toHaveLength(0);
  });
});
