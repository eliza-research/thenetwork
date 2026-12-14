import { describe, expect, test } from "vitest";
import { relayClefProb } from "../src/relayClef.ts";

describe("eng-relay-clef-prob-nan", () => {
  test("eng-relay-clef-prob-nan", () => {
    expect(relayClefProb({ w: {}, b: 0, direct: "scam", hold: 0.5 } as never, { scam: Number.NaN })).toBe(1); expect(relayClefProb({ w: { scam: Number.NaN }, b: 0, hold: 0.5 } as never, { scam: 1 })).toBe(1);
    expect(relayClefProb({ w: {}, b: 0, direct: "scam", hold: 0.5 } as never, { scam: 0.25 })).toBe(0.25);
  });
});
