import { describe, expect, test } from "vitest";
import { networkProbeText } from "../src/packs/network/copy.ts";
describe("networkProbeText spelling", () => {
  const ctx = { lane: " Romance ", kind: "intro", when: "Thursday", othersCount: 1, contributor: false };
  test("padded capitalised lane and kind read canonical", () => {
    expect(networkProbeText(ctx, "coffee")).toContain("go on a date");
    expect(networkProbeText({ ...ctx, lane: "exchange" }, "a bike")).toContain("local exchange");
    expect(networkProbeText({ ...ctx, lane: "social", kind: " Network_Growth " }, "coffee")).toContain("Know someone");
  });
});
