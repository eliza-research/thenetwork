import { describe, expect, test } from "vitest";
import { isOwnCalendarIcsUrl } from "../src/ics.ts";

describe("isOwnCalendarIcsUrl with an IDN own-domain", () => {
  test("a unicode own-domain matches its punycoded URL host", () => {
    // The URL parser punycodes the host, so comparing it with the raw unicode
    // domain never matched and an own calendar URL read as foreign.
    expect(isOwnCalendarIcsUrl("https://münchen.example/cal/abc.def.ics", "münchen.example")).toBe(true);
    expect(isOwnCalendarIcsUrl("https://xn--mnchen-3ya.example/cal/abc.def.ics", "münchen.example")).toBe(true);
    expect(isOwnCalendarIcsUrl("https://app.münchen.example/cal/abc.def.ics", "MÜNCHEN.example.")).toBe(true);
    expect(isOwnCalendarIcsUrl("https://münchen.example.evil.example/cal/abc.def.ics", "münchen.example")).toBe(false);
    expect(isOwnCalendarIcsUrl("https://notmünchen.example/cal/abc.def.ics", "münchen.example")).toBe(false);
  });

  test("a domain carrying a scheme, port, path or userinfo still fails closed", () => {
    expect(isOwnCalendarIcsUrl("https://slop.date/cal/abc.def.ics", "https://slop.date")).toBe(false);
    expect(isOwnCalendarIcsUrl("https://slop.date/cal/abc.def.ics", "slop.date:443")).toBe(false);
    expect(isOwnCalendarIcsUrl("https://slop.date/cal/abc.def.ics", "slop.date/cal")).toBe(false);
    expect(isOwnCalendarIcsUrl("https://slop.date/cal/abc.def.ics", "user@slop.date")).toBe(false);
    expect(isOwnCalendarIcsUrl("https://slop.date/cal/abc.def.ics", "slop.date")).toBe(true);
  });
});
