import { describe, expect, test } from "vitest";
import { Trust } from "../src/trust.ts";

describe("Trust future blocks", () => {
  test("future block stamps are not recent blocks", () => {
    const trust = new Trust();
    const now = 1_800_000_000_000;
    trust.importState([{ id: "a" as never, score: 0, level: "ok", events: [], reportsFrom: [],
      blocksMade: [now + 86_400_000, now + 2 * 86_400_000], blockedStrangers: ["x" as never, "y" as never] }]);
    trust.block("a" as never, now, { target: "z" as never });
    expect(trust.get("a" as never).score).toBe(0);
    expect(trust.get("a" as never).blocksMade).toEqual([now]);
  });
});
