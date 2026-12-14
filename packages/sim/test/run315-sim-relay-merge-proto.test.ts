import { describe, expect, test } from "vitest";
import { emptyRelayStats, mergeRelayStats } from "../src/apps/slop/relay.ts";

describe("sim-relay-merge-proto", () => {
  test("sim-relay-merge-proto", () => {
    const s = emptyRelayStats(); s.byClass = JSON.parse('{"__proto__":{"n":2,"stopped":1,"contentStopped":0}}');
    expect(mergeRelayStats([s]).byClass["__proto__"]!.n).toBe(2);
  });
});
