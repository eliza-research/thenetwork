import { describe, expect, test } from "vitest";
import { Trust } from "../src/trust.ts";

describe("Trust block abuse threshold", () => {
  test("a fourth stranger block flags when no abuse event exists yet", () => {
    const trust = new Trust();
    const now = 1_800_000_000_000;
    trust.importState([{ id: "a" as never, score: 0, level: "ok", events: [], reportsFrom: [],
      blocksMade: [now - 1000, now - 2000, now - 3000], blockedStrangers: ["x" as never, "y" as never, "z" as never] }]);
    trust.block("a" as never, now, { target: "w" as never });
    expect(trust.get("a" as never).score).toBe(2);
    trust.block("a" as never, now, { target: "v" as never });
    expect(trust.get("a" as never).score).toBe(2);
  });
});
