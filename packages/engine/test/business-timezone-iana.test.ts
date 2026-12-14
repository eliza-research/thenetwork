import { describe, expect, test } from "vitest";
import { ianaUtcOffsetHours, locationOk, timezoneOk } from "../src/packs/business/rules.ts";

const cand = (tzs: string[]) => ({ timezones: new Set(tzs) }) as any;
const job = (tz: string) => ({ mode: "remote", timezone: tz }) as any;

describe("timezoneOk: a real IANA zone outside the offset table still resolves", () => {
  test("nearby unlisted zones pass", () => {
    expect(timezoneOk(cand(["Asia/Jakarta"]), job("Asia/Makassar"))).toBe(true); // 1h apart
    expect(timezoneOk(cand(["America/Boise"]), job("America/Denver"))).toBe(true); // same offset
    expect(timezoneOk(cand(["Asia/Jakarta"]), job("Asia/Singapore"))).toBe(true); // 1h apart
  });

  test("fractional offsets resolve", () => {
    expect(ianaUtcOffsetHours("Asia/Kathmandu")).toBe(5.75);
  });

  test("far-apart and invalid zones still fail", () => {
    expect(timezoneOk(cand(["Asia/Jakarta"]), job("Pacific/Auckland"))).toBe(false);
    expect(ianaUtcOffsetHours("Not/AZone")).toBeUndefined();
    expect(timezoneOk(cand(["Asia/Jakarta"]), job("Not/AZone"))).toBe(false);
  });

  test("locationOk accepts a remote Makassar job for a Jakarta candidate", () => {
    const candidate = { modes: new Set(["remote"]), timezones: new Set(["Asia/Jakarta"]) } as any;
    expect(locationOk(candidate, job("Asia/Makassar"))).toBe(true);
  });
});
