import { describe, expect, test } from "vitest";
import { locationOk, timezoneOk } from "../src/packs/business/rules.ts";

const cand = (tzs: string[]) => ({ timezones: new Set(tzs) }) as any;
const job = (tz: string) => ({ mode: "remote", timezone: tz }) as any;

describe("timezoneOk: UTC is a real timezone, not a wildcard", () => {
  test("rejects far-apart UTC pairs", () => {
    expect(timezoneOk(cand(["UTC"]), job("asia/tokyo"))).toBe(false); // 9h apart
    expect(timezoneOk(cand(["asia/tokyo"]), job("UTC"))).toBe(false); // 9h apart
    expect(timezoneOk(cand(["UTC"]), job("america/new_york"))).toBe(false); // 5h apart
  });

  test("still passes nearby and identical zones", () => {
    expect(timezoneOk(cand(["UTC"]), job("UTC"))).toBe(true); // same zone
    expect(timezoneOk(cand(["UTC"]), job("europe/london"))).toBe(true); // 0h apart
    expect(timezoneOk(cand(["america/new_york"]), job("america/chicago"))).toBe(true); // 1h apart
  });

  test("locationOk rejects a remote Tokyo job for a UTC candidate", () => {
    const candidate = { modes: new Set(["remote"]), timezones: new Set(["UTC"]) } as any;
    expect(locationOk(candidate, job("asia/tokyo"))).toBe(false);
  });
});

