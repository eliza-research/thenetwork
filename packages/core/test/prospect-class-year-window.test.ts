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
  it("follows the clock when nowYear is omitted", () => {
    // The default used to be a hard-coded 2026, which reintroduced the frozen-year
    // bug one level up: a caller that forgets the option must still track the clock.
    const y = new Date().getFullYear() + 1;
    expect(parseExternalProspectReply(`class of ${y}`).underage).toBe(true);
  });

  it("does not read two-digit years across a century boundary", () => {
    // At nowYear 2095 the window runs to 2108; '05 in real text is the adult class
    // of 2005, so the two-digit form must not be offered once the window crosses 2100.
    expect(parseExternalProspectReply("class of '05, alumni newsletter", { nowYear: 2095 }).underage).toBe(false);
    expect(parseExternalProspectReply("class of 2105", { nowYear: 2095 }).underage).toBe(true);
  });
});
