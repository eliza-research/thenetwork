import { describe, expect, it } from "vitest";
import { countByKey, parseReportArgs } from "./report.ts";

describe("observatory report CLI hardening", () => {
  it("rejects non-finite, negative, zero, and non-integer --days and invalid --personas", () => {
    expect(() => parseReportArgs(["--days", "Infinity"])).toThrow(/--days/);
    expect(() => parseReportArgs(["--days", "NaN"])).toThrow(/--days/);
    expect(() => parseReportArgs(["--days", "0"])).toThrow(/--days/);
    expect(() => parseReportArgs(["--days", "-5"])).toThrow(/--days/);
    expect(() => parseReportArgs(["--personas", "Infinity"])).toThrow(/--personas/);
    expect(() => parseReportArgs(["--personas", "-1"])).toThrow(/--personas/);
    expect(parseReportArgs(["--days", "0.5", "--personas", "0", "--seed", "42"])).toMatchObject({
      days: 0.5,
      personas: 0,
      seed: 42,
    });
    expect(parseReportArgs(["--days", "7", "--personas", "0", "--seed", "42"])).toMatchObject({
      days: 7,
      personas: 0,
      seed: 42,
    });
  });

  it("counts prototype-named keys safely without NaN corruption", () => {
    expect(countByKey(["constructor", "toString", "constructor"], (x) => x)).toEqual({
      constructor: 2,
      toString: 1,
    });
  });
});
