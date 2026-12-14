import { describe, expect, test } from "vitest";
import { timeZoneLabel } from "../src/smsCopy.ts";

describe("core-sms-etc-utc-label", () => {
  test("core-sms-etc-utc-label", () => {
    expect(timeZoneLabel("Etc/UTC")).toBe("UTC"); expect(timeZoneLabel("etc/gmt")).toBe("UTC");
    expect(timeZoneLabel("America/New_York")).toBe("Eastern time");
  });
});
