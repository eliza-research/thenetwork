import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "send_skipped", at: 0, actor_id: "m1", payload }) as never;
describe("send-skipped kind and reason in event lines", () => {
  test("a malformed kind or reason reads as unspecified", () => {
    expect(describeEvent(row({ kind: {}, reason: {} })).text).toBe("Send skipped: unspecified (unspecified reason)");
    expect(describeEvent(row({ kind: ["invite"], reason: 7 })).text).toBe("Send skipped: unspecified (unspecified reason)");
    expect(describeEvent(row({ kind: "  ", reason: "" })).text).toBe("Send skipped: unspecified (unspecified reason)");
    expect(describeEvent(row({})).text).toBe("Send skipped: unspecified (unspecified reason)");
  });
  test("a well-formed kind and reason still render", () => {
    expect(describeEvent(row({ kind: "invite", reason: "quiet_hours" })).text).toBe("Send skipped: invite (quiet hours)");
  });
});
