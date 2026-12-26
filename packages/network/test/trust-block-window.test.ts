import { describe, expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { Trust } from "../src/trust.ts";

const T0 = 1_700_000_000_000;

describe("trust block abuse window", () => {
  test("a stranger blocked again after the window counts toward a new window", () => {
    const trust = new Trust();
    trust.block("a", T0, { target: "x" });
    trust.block("a", T0 + 15 * DAY, { target: "y" });
    trust.block("a", T0 + 16 * DAY, { target: "z" });
    expect(trust.get("a").score).toBe(0);
    trust.block("a", T0 + 17 * DAY, { target: "x" });
    expect(trust.get("a").score).toBe(2);
    expect(trust.get("a").events.map(e => e.kind)).toEqual(["block_abuse"]);
  });

  test("a repeat block inside the window still counts once", () => {
    const trust = new Trust();
    trust.block("a", T0, { target: "x" });
    trust.block("a", T0 + DAY, { target: "x" });
    trust.block("a", T0 + 2 * DAY, { target: "y" });
    expect(trust.get("a").score).toBe(0);
  });

  test("block times survive an export/import round trip", () => {
    const trust = new Trust();
    trust.block("a", T0, { target: "x" });
    const restored = new Trust();
    restored.importState(trust.exportState());
    restored.block("a", T0 + 15 * DAY, { target: "y" });
    restored.block("a", T0 + 16 * DAY, { target: "z" });
    restored.block("a", T0 + 17 * DAY, { target: "x" });
    expect(restored.get("a").score).toBe(2);
  });

  test("legacy state without block times does not double-count a re-blocked stranger", () => {
    // Persisted before blockedStrangerAt existed: the strangers are known
    // and their blocks are in blocksMade, but no per-stranger time was kept.
    const restored = new Trust();
    restored.importState([{ id: "a", score: 0, level: "ok", events: [], reportsFrom: [], blocksMade: [T0, T0 + DAY], blockedStrangers: ["x", "y"] }]);
    restored.block("a", T0 + 2 * DAY, { target: "x" }); // already counted in this window
    restored.block("a", T0 + 3 * DAY, { target: "z" });
    expect(restored.get("a").blocksMade).toHaveLength(3);
    expect(restored.get("a").score).toBe(0);
    // Once the window holding the legacy blocks has passed, x counts again.
    restored.block("a", T0 + 15 * DAY, { target: "x" });
    restored.block("a", T0 + 16 * DAY, { target: "w" });
    expect(restored.get("a").score).toBe(2);
  });

  test("legacy state with no counted blocks does not suppress a re-block", () => {
    const restored = new Trust();
    restored.importState([{ id: "a", score: 0, level: "ok", events: [], reportsFrom: [], blocksMade: [], blockedStrangers: ["x"] }]);
    restored.block("a", T0, { target: "x" });
    restored.block("a", T0 + DAY, { target: "y" });
    restored.block("a", T0 + 2 * DAY, { target: "z" });
    expect(restored.get("a").score).toBe(2);
  });

  test("forgetting a blocked member removes their block from the count", () => {
    const trust = new Trust();
    trust.block("a", T0, { target: "x" });
    trust.block("a", T0 + DAY, { target: "gone" });
    trust.forget("gone");
    trust.block("a", T0 + 2 * DAY, { target: "y" });
    expect(trust.get("a").score).toBe(0);
  });
});
