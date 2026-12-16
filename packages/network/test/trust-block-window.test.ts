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

  test("forgetting a blocked member removes their block from the count", () => {
    const trust = new Trust();
    trust.block("a", T0, { target: "x" });
    trust.block("a", T0 + DAY, { target: "gone" });
    trust.forget("gone");
    trust.block("a", T0 + 2 * DAY, { target: "y" });
    expect(trust.get("a").score).toBe(0);
  });
});
