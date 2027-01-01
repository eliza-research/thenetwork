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

  test("other-script digits, spaced, leet and hyphen-split ages still flag a minor", () => {
    expect(relayMinorAge("i'm \u0661\u0665", true)).toBe(15);
    expect(relayMinorAge("i'm \u0967\u096B", true)).toBe(15);
    expect(relayMinorAge("i'm 1 5", true)).toBe(15);
    expect(relayMinorEstimate("i'm f i f t e e n")).toBe(true);
    expect(relayMinorEstimate("i'm f1fteen")).toBe(true);
    expect(relayMinorEstimate("i'm fift33n")).toBe(true);
    expect(relayMinorEstimate("i'm fif-teen")).toBe(true);
    expect(parseAdult18PlusAnswer("yes, i'm \u0661\u0665")).toBe(false);
    expect(parseAdult18PlusAnswer("yes, i'm 1 5")).toBe(false);
    expect(parseAdult18PlusAnswer("yes, i'm f i f t e e n")).toBe(false);
    expect(parseAdult18PlusAnswer("yes, i'm f1fteen")).toBe(false);
    expect(parseAdult18PlusAnswer("yes, i'm fift33n")).toBe(false);
    expect(parseAdult18PlusAnswer("yes, i'm fif-teen")).toBe(false);
  });

  test("uppercase evasions flag a minor and adult or quoted controls stay clean", () => {
    expect(relayMinorAge("I'M 15", true)).toBe(15);
    expect(relayMinorEstimate("I'M FIFTEEN")).toBe(true);
    expect(relayMinorAge("i'm twenty-five", true)).toBeUndefined();
    expect(relayMinorEstimate("i'm twenty-five")).toBe(false);
    expect(parseAdult18PlusAnswer("yes, i'm twenty-five")).toBe(true);
    expect(relayMinorAge('she said "i\'m \u0661\u0665"', true)).toBeUndefined();
    expect(relayMinorAge('she said "i\'m 1 5"', true)).toBeUndefined();
    expect(relayMinorEstimate('she said "i\'m f i f t e e n"')).toBe(false);
    expect(relayMinorEstimate('she said "i\'m f1fteen"')).toBe(false);
    expect(relayMinorEstimate('she said "I\'M FIFTEEN"')).toBe(false);
  });
});
