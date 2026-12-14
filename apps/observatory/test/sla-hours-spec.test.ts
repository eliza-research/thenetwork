import { describe, expect, it } from "vitest";
import { slaHours } from "../src/apps.ts";

describe("slaHours spec entries", () => {
  it("reads plain app:hours entries", () => {
    expect(slaHours("slop:2,peon:24.5")).toMatchObject({ slop: 2, peon: 24.5 });
    expect(slaHours("")).toMatchObject({ slop: 6, peon: 24 });
  });
  it("refuses an entry with extra fields, a non-decimal value or a repeated app", () => {
    expect(() => slaHours("slop:2:extra")).toThrow("OBSERVATORY_REVIEW_SLA_HOURS");
    expect(() => slaHours("slop:0x2")).toThrow("OBSERVATORY_REVIEW_SLA_HOURS");
    expect(() => slaHours("slop:1e1")).toThrow("OBSERVATORY_REVIEW_SLA_HOURS");
    expect(() => slaHours("slop:2,slop:3")).toThrow("OBSERVATORY_REVIEW_SLA_HOURS");
  });
});
