import { describe, expect, test } from "vitest";
import { gigRateOk, type GigProfile, type GigWorkerProfile } from "../src/packs/business/gig.ts";

const gig = (extra: Partial<GigProfile>): GigProfile =>
  ({ rateUnit: "GigDaily", rateMinCents: 40000, rateMaxCents: 40004, ...extra }) as GigProfile;
const worker = (floors: GigWorkerProfile["floors"]): GigWorkerProfile =>
  ({ floors }) as GigWorkerProfile;

describe("gigRateOk exact hourly comparison", () => {
  test("a daily max that rounds up to the hourly floor still falls short of it", () => {
    // 40004/day is 5000.5/h: rounded display reads 5001/h, but a worker
    // whose floor is 5001/h needs 40008/day.
    expect(gigRateOk(worker({ GigHourly: 5001 }), gig({}))).toBe(false);
    expect(gigRateOk(worker({ GigHourly: 5000 }), gig({}))).toBe(true);
    expect(gigRateOk(worker({ GigHourly: 5001 }), gig({ rateMaxCents: 40008 }))).toBe(true);
  });

  test("direct-unit floors and exact daily equivalents are unchanged", () => {
    expect(gigRateOk(worker({ GigDaily: 40004 }), gig({}))).toBe(true);
    expect(gigRateOk(worker({ GigDaily: 40005 }), gig({}))).toBe(false);
  });
});
