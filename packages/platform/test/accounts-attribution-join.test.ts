import { describe, expect, test } from "vitest";
import { parseJoin } from "../src/accounts.ts";

const joinBody = (attribution: unknown) => ({
  firstName: "Ana",
  age: 30,
  consent: { sms: true, version: "v1" },
  attribution,
});

describe("parseJoin attribution", () => {
  test("a machine-captured attribution the server cannot store does not block the join", () => {
    // The site captures utm_* from the landing URL into session storage and the
    // join form sends it back. A dated campaign id holds a 10+ digit run, so
    // parseAttribution refuses to store it; the person never typed it and
    // cannot fix it, so the join must proceed without the attribution.
    const input = parseJoin(joinBody({ utmSource: "ig", utmCampaign: "2026-12-16-1234" }));
    expect(input).toBeDefined();
    expect(input?.attribution).toBeUndefined();
  });

  test("a storable attribution is still kept", () => {
    const input = parseJoin(joinBody({ utmSource: "ig", utmCampaign: "winter-2026" }));
    expect(input?.attribution).toEqual({ utmSource: "ig", utmCampaign: "winter-2026" });
  });
});
