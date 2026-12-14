import { describe, expect, it } from "vitest";
import { gigSlateCap, type GigProfile } from "../src/packs/business/gig.ts";

const world = { get: () => ({ recentProactive: 0 }) } as never;
const gig = (seatCap: number | undefined, slots = 2) => ({ id: "gig-1", slots, seatCap }) as GigProfile;

describe("gigSlateCap seat cap", () => {
  it("falls back to the slot count when the seat cap is not finite", () => {
    expect(gigSlateCap(world, gig(undefined))).toBe(6);
    expect(gigSlateCap(world, gig(1))).toBe(3);
    expect(gigSlateCap(world, gig(Number.NaN))).toBe(6);
    expect(gigSlateCap(world, gig(Number.POSITIVE_INFINITY))).toBe(6);
    expect(gigSlateCap(world, gig(Number.NaN, Number.NaN))).toBe(0);
  });
});
