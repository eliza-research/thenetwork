import { describe, expect, test } from "vitest";
import { canInterrupt, canSendLogistics, composeMessage } from "../src/attention.ts";

describe("eng-outstanding-count-corrupt", () => {
  test("eng-outstanding-count-corrupt", () => {
    expect(canSendLogistics({ outboundSinceInbound: -1 } as never)).toBe(false);
    expect(canSendLogistics({ outboundSinceInbound: 1.5 } as never)).toBe(false);
    expect(canInterrupt({ outboundSinceInbound: Number.NaN } as never)).toBe(false);
    expect(canSendLogistics({ outboundSinceInbound: 1 } as never)).toBe(true);
    const member = { memberId: "m1", state: "normal", age: 30, tz: "America/New_York", quietHours: [22, 7], onlyWhenAsked: false, prefs: { mode: "digest" } };
    const compose = (outboundSinceInbound: number) => composeMessage({ member, items: [], ledger: [], unansweredCount: 0, conversation: { outboundSinceInbound }, now: Date.UTC(2026, 0, 5, 17, 0), mode: "digest" } as never);
    expect(compose(Number.NaN)).toMatchObject({ send: false, reason: "conversation_streak" });
    expect(compose(-1)).toMatchObject({ send: false, reason: "conversation_streak" });
  });
});
