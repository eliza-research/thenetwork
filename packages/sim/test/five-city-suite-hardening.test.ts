import { describe, expect, test } from "vitest";
import {
  countTranscriptCanaryLeaks,
  makeScenario,
  parseFiveCityCliSeed,
  validateFiveCitySuiteOptions,
} from "../src/fiveCitySuite.ts";

describe("sim/fiveCitySuite hardening", () => {
  test("makeScenario fails closed when checks array is empty", () => {
    const empty = makeScenario("S0", "Empty", "sf", "love", "happy", [], [], "none");
    expect(empty.pass).toBe(false);

    const passing = makeScenario("S1", "Pass", "sf", "love", "happy", [{ name: "c1", pass: true, detail: "ok" }], [], "ok");
    expect(passing.pass).toBe(true);
  });

  test("validateFiveCitySuiteOptions and parseFiveCityCliSeed reject NaN, non-integers, and under-sized perCity", () => {
    expect(validateFiveCitySuiteOptions()).toEqual({ seed: 42, perCity: 30 });
    expect(() => validateFiveCitySuiteOptions({ seed: Number.NaN })).toThrow(RangeError);
    expect(() => validateFiveCitySuiteOptions({ perCity: 5 })).toThrow(RangeError);
    expect(() => validateFiveCitySuiteOptions({ perCity: Number.NaN })).toThrow(RangeError);

    expect(parseFiveCityCliSeed([])).toBe(42);
    expect(parseFiveCityCliSeed(["--seed", "123"])).toBe(123);
    expect(() => parseFiveCityCliSeed(["--seed"])).toThrow(RangeError);
    expect(() => parseFiveCityCliSeed(["--seed", "abc"])).toThrow(RangeError);
    expect(() => parseFiveCityCliSeed(["--seed", ""])).toThrow(RangeError);
  });

  test("countTranscriptCanaryLeaks ignores blank canaries, matches case-insensitively, and normalizes recipient names", () => {
    const members = [
      { firstName: "Maya", name: "Maya Chen", canary: "CANARY-SECRET-42" },
      { firstName: "Blank", name: "Blank User", canary: "   " },
    ];
    const transcript = [
      { atMs: 1, atLabel: "t1", from: "Eliza", to: "maya ", text: "Your canary-secret-42 is private", app: "love" as const },
      { atMs: 2, atLabel: "t2", from: "Eliza", to: "Theo", text: "Hi Theo, mentioned canary-secret-42 here", app: "love" as const },
      { atMs: 3, atLabel: "t3", from: "Eliza", to: "Theo", text: "Normal message without secrets", app: "love" as const },
    ];
    expect(countTranscriptCanaryLeaks(transcript, members)).toBe(1);
  });
});
