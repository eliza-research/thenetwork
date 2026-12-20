import { describe, expect, it } from "vitest";
import { parseExternalProspectReply } from "../src/externalMatchmaker.ts";

describe("prospect class-year underage gate tracks nowYear", () => {
  it("flags a current-year graduating class as underage", () => {
    // A senior graduating this year is 17 or 18; the gate must not let them through.
    expect(parseExternalProspectReply("class of 2026", { nowYear: 2026 }).underage).toBe(true);
  });

  it("flags the next years the same way the birth-year branch does", () => {
    expect(parseExternalProspectReply("class of 2030", { nowYear: 2026 }).underage).toBe(true);
    expect(parseExternalProspectReply("class of '29", { nowYear: 2026 }).underage).toBe(true);
  });

  it("still flags class years when the clock moves forward", () => {
    // The birth-year branch is relative to nowYear; the class-year branch must be too.
    expect(parseExternalProspectReply("class of 2045", { nowYear: 2045 }).underage).toBe(true);
    expect(parseExternalProspectReply("class of '45", { nowYear: 2045 }).underage).toBe(true);
  });

  it("does not flag an adult class year", () => {
    expect(parseExternalProspectReply("class of 2015, decade reunion", { nowYear: 2026 }).underage).toBe(false);
  });
});
