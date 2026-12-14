import { describe, expect, test } from "vitest";
import { threadMessage } from "../src/relay.ts";

describe("eng-thread-message-alias", () => {
  test("eng-thread-message-alias", () => {
    const photos = ["p1"]; const reasons = ["ok"]; const msg = threadMessage({ decision: "pass", rendered: "hi", photos, record: { opportunityId: "o1", itemId: "i1", from: "m1", to: "m2", at: 1, kind: "text", decision: "pass", reasons } } as never); photos.push("p2"); reasons.push("late"); expect(msg.photoIds).toEqual(["p1"]); expect(msg.reasons).toEqual(["ok"]);
    const msg2 = threadMessage({ decision: "pass", rendered: "hi", photos: ["p1"], record: { opportunityId: "o1", itemId: "i1", from: "m1", to: "m2", at: 1, kind: "text", decision: "pass", reasons: ["ok"] } } as never); expect(msg2.photoIds).toEqual(["p1"]); expect(msg2.rendered).toBe("hi");
  });
});
