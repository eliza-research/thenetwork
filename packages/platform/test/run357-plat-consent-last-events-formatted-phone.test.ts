import { describe, expect, test } from "vitest";
import { lastEvents } from "../src/consent.ts";

describe("plat-consent-last-events-formatted-phone", () => {
  test("plat-consent-last-events-formatted-phone", () => {
    const events = [{ e164: "+12125550101", app: null, state: "opted_out", source: "keyword:stop", at: 5 }] as never;
    expect(lastEvents(events, "(212) 555-0101", "slop" as never).global?.at).toBe(5);
    expect(lastEvents(events, "+12125550102", "slop" as never).global).toBeUndefined();
  });
});
