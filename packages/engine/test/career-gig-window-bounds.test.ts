import { describe, expect, it } from "vitest";
import { HOUR } from "@thenetwork/core";
import { gigWindowOk, type GigProfile, type GigWorkerProfile } from "../src/packs/career/gig.ts";

const NOW = Date.UTC(2026, 11, 12, 9);

function makeGig(windowStart: number, windowEnd: number): GigProfile {
  return {
    id: "g1",
    market: "sf",
    mode: "onsite",
    verified: true,
    open: true,
    windowStart,
    windowEnd,
    skills: [],
  } as unknown as GigProfile;
}

function makeWorker(availStart?: number, availEnd?: number): GigWorkerProfile {
  return {
    id: "w1",
    market: "sf",
    modes: new Set(["onsite"]),
    areas: new Set(),
    skills: new Map(),
    availStart,
    availEnd,
  } as unknown as GigWorkerProfile;
}

describe("career gig window availability bounds", () => {
  const gig = makeGig(NOW + HOUR, NOW + 3 * HOUR);

  it("rejects empty, reversed, and non-finite worker availability intervals", () => {
    expect(gigWindowOk(makeWorker(NOW + 2 * HOUR, NOW + 2 * HOUR), gig, NOW)).toBe(false);
    expect(gigWindowOk(makeWorker(NOW + 2.5 * HOUR, NOW + 1.5 * HOUR), gig, NOW)).toBe(false);
    expect(gigWindowOk(makeWorker(Number.NaN, NOW + 2 * HOUR), gig, NOW)).toBe(false);
    expect(gigWindowOk(makeWorker(NOW + 1.5 * HOUR, Number.POSITIVE_INFINITY), gig, NOW)).toBe(false);
  });

  it("accepts a positive-length overlapping worker availability interval and rejects disjoint ones", () => {
    expect(gigWindowOk(makeWorker(NOW + 1.5 * HOUR, NOW + 2.5 * HOUR), gig, NOW)).toBe(true);
    expect(gigWindowOk(makeWorker(NOW + 3 * HOUR, NOW + 4 * HOUR), gig, NOW)).toBe(false);
  });
});
