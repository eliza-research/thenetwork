import { describe, expect, test } from "vitest";
import { keywordEvent, lastEvents } from "../src/consent.ts";

describe("platform-lastevents-alias", () => {
  test("platform-lastevents-alias", () => {
    const events = [{ e164: "+12125550101", app: "slop", state: "opted_out", source: "keyword:stop", at: 1 }] as never;
    const last = lastEvents(events, "+12125550101", "slop");
    last.app!.state = "opted_in";
    expect(events[0].state).toBe("opted_out");
  });
});
