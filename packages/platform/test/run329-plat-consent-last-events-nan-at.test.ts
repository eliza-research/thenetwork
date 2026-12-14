import { describe, expect, test } from "vitest";
import { lastEvents } from "../src/consent.ts";

describe("plat-consent-last-events-nan-at", () => {
  test("plat-consent-last-events-nan-at", () => {
    const events = [{ e164: "+12125550101", app: "ntwrk", state: "opted_out", source: "keyword:stop", at: Number.NaN }, { e164: "+12125550101", app: "ntwrk", state: "opted_in", source: "keyword:start", at: 10 }]; expect(lastEvents(events as never, "+12125550101", "ntwrk" as never).app?.state).toBe("opted_in");
    const events2 = [{ e164: "+12125550101", app: null, state: "opted_out", source: "keyword:stop", at: 10 }]; expect(lastEvents(events2 as never, "+12125550101", "ntwrk" as never).global?.state).toBe("opted_out");
  });
});
