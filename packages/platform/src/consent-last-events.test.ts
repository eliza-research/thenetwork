import { describe, expect, it } from "vitest";
import { lastEvents, type ConsentEvent } from "./consent.ts";

describe("lastEvents", () => {
  it("a NaN-time event does not block a later event for the same app", () => {
    const events = [
      { e164: "+12125550101", app: "ntwrk", state: "opted_out", source: "x", at: NaN },
      { e164: "+12125550101", app: "ntwrk", state: "opted_in", source: "x", at: 2_000 },
    ] as ConsentEvent[];
    expect(lastEvents(events, "+12125550101", "ntwrk" as never).app?.state).toBe("opted_in");
  });
});
