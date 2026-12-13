import { describe, expect, test } from "vitest";
import { lastEvents, type ConsentEvent } from "../src/consent.ts";
const ev = (over: Partial<ConsentEvent>): ConsentEvent => ({
  e164: "+15551234567", app: "slop", state: "opted_out", source: "keyword:stop", at: 100, ...over,
});
describe("lastEvents duplicate refs", () => {
  test("a replayed ref with a conflicting state is ignored", () => {
    const out = lastEvents([
      ev({ ref: "msg1", state: "opted_out" }),
      ev({ ref: "msg1", state: "opted_in" }),
    ], "+15551234567", "slop");
    expect(out.app?.state).toBe("opted_out");
    const updated = lastEvents([
      ev({ ref: "msg1", state: "opted_out" }),
      ev({ ref: "msg2", state: "opted_in", at: 200 }),
    ], "+15551234567", "slop");
    expect(updated.app?.state).toBe("opted_in");
  });
});
