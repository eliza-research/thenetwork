import { describe, expect, it } from "vitest";
import { lastEvents, type ConsentEvent } from "../src/consent.ts";

const ev = (over: Partial<ConsentEvent>): ConsentEvent => ({ e164: "+12125550101", app: "slop" as never, state: "opted_in", source: "test", at: 0, ...over });

describe("lastEvents non-finite times", () => {
  it("a NaN-timestamped event cannot stick as the last event", () => {
    const last = lastEvents([
      ev({ state: "opted_out", at: NaN }),
      ev({ state: "opted_in", at: 10 }),
      ev({ app: null, state: "opted_out", at: Infinity }),
    ], "+12125550101", "slop" as never);
    expect(last.app?.state).toBe("opted_in");
    expect(last.global).toBeUndefined();
  });
});
