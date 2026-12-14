import { describe, expect, test } from "vitest";
import { standingObservations } from "../src/match/standing.ts";

describe("standing-null-row", () => {
  test("standing-null-row", () => {
    const w = { input: { memberStanding: [null] }, pack: { id: "ntwrk" }, now: 1000 } as never;
    expect(() => standingObservations(w)).not.toThrow();
  });
});
