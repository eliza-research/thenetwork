import { describe, expect, test } from "vitest";
import { slaHours } from "../src/apps.ts";

describe("slaHours entry shape", () => {
  test("extra segments, repeats and non-decimal hours are refused", () => {
    expect(() => slaHours("slop:6:extra")).toThrow("OBSERVATORY_REVIEW_SLA_HOURS");
    expect(() => slaHours("slop:6,slop:2")).toThrow("OBSERVATORY_REVIEW_SLA_HOURS");
    expect(() => slaHours("slop:0x6")).toThrow("OBSERVATORY_REVIEW_SLA_HOURS");
    expect(() => slaHours("slop:1e1")).toThrow("OBSERVATORY_REVIEW_SLA_HOURS");
    expect(() => slaHours("slop:.5")).toThrow("OBSERVATORY_REVIEW_SLA_HOURS");
    expect(() => slaHours("slop:0")).toThrow("OBSERVATORY_REVIEW_SLA_HOURS");
  });
  test("plain decimal entries and defaults still read", () => {
    expect(slaHours("slop:6.5,peon:24")).toMatchObject({ slop: 6.5, peon: 24, ntwrk: 12 });
    expect(slaHours("")).toMatchObject({ slop: 6, peon: 24, ntwrk: 12 });
    expect(() => slaHours("tinder:3")).toThrow("OBSERVATORY_REVIEW_SLA_HOURS");
  });
});
