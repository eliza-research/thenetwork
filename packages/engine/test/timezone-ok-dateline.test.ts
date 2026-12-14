import { describe, expect, test } from "vitest";
import { timezoneOk } from "../src/packs/business/rules.ts";

const candidate = (tz: string) => ({ timezones: new Set([tz]) }) as never;
const job = (timezone: string) => ({ mode: "remote", timezone }) as never;

describe("timezoneOk across the date line", () => {
  test("offsets either side of the date line are close, not a day apart", () => {
    expect(timezoneOk(candidate("UTC-10"), job("UTC+14"))).toBe(true);
    expect(timezoneOk(candidate("UTC+13"), job("UTC-11"))).toBe(true);
    expect(timezoneOk(candidate("UTC-12"), job("UTC+12"))).toBe(true);
  });

  test("genuinely distant offsets still fail and nearby ones still pass", () => {
    expect(timezoneOk(candidate("UTC-10"), job("UTC+2"))).toBe(false);
    expect(timezoneOk(candidate("UTC+1"), job("UTC+3"))).toBe(true);
    expect(timezoneOk(candidate("UTC+14"), job("UTC+10"))).toBe(false);
  });

  test("a raw gap past a full day still measures the true circular distance", () => {
    expect(timezoneOk(candidate("UTC+14"), job("UTC-12"), 1)).toBe(false);
    expect(timezoneOk(candidate("UTC+14"), job("UTC-12"), 2)).toBe(true);
  });
});
