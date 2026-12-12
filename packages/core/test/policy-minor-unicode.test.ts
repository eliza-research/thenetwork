import { describe, expect, test } from "vitest";
import { parseAdult18PlusAnswer } from "../src/externalEvents.ts";
import { parseExternalProspectReply } from "../src/externalMatchmaker.ts";
import { relayMinorAge, relayMinorEstimate } from "../src/policy.ts";

describe("minor age reading folds Unicode look-alikes", () => {
  test("fullwidth, homoglyph, zero-width and diacritic evasions still flag a minor", () => {
    expect(relayMinorAge("i'm \uFF11\uFF12", true)).toBe(12);
    expect(relayMinorAge("\u0456'm 15", true)).toBe(15);
    expect(relayMinorEstimate("i'm fift\u0435en")).toBe(true);
    expect(relayMinorEstimate("i'm fif\u200Bteen")).toBe(true);
    expect(relayMinorEstimate("i'm f\u00EDfteen")).toBe(true);
    expect(parseAdult18PlusAnswer("yes, i'm fift\u0435en")).toBe(false);
    expect(parseExternalProspectReply("i'm \uFF11\uFF15").underage).toBe(true);
    expect(relayMinorAge("i'm 25", true)).toBeUndefined();
    expect(relayMinorEstimate("i'm 25")).toBe(false);
    expect(parseAdult18PlusAnswer("yes, i'm 25")).toBe(true);
    expect(relayMinorAge('she said "i\'m 15"', true)).toBeUndefined();
    expect(relayMinorEstimate('she said "i\'m fift\u0435en"')).toBe(false);
  });
});
