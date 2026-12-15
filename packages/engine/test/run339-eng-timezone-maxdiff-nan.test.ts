import { describe, expect, test } from "vitest";
import { timezoneOk } from "../src/packs/business/rules.ts";

describe("eng-timezone-maxdiff-nan", () => {
  test("eng-timezone-maxdiff-nan", () => {
    const cand = { timezones: new Set(["America/New_York"]) } as never;
    const job = { mode: "remote", timezone: "America/Chicago" } as never;
    expect(timezoneOk(cand, job, NaN)).toBe(true);
    expect(timezoneOk(cand, job, -1)).toBe(true);
    expect(timezoneOk(cand, job, 0)).toBe(false);
    expect(timezoneOk(cand, job, 1)).toBe(true);
  });
});
