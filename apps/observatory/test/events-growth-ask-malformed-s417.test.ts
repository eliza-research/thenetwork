import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "growth_ask", at: 0, actor_id: "m1", payload }) as never;
describe("growth-ask kind in event lines", () => {
  test("a malformed kind reads as unspecified", () => {
    expect(describeEvent(row({ kind: {} })).text).toBe("Growth ask (unspecified)");
    expect(describeEvent(row({ kind: ["referral"] })).text).toBe("Growth ask (unspecified)");
    expect(describeEvent(row({ kind: 7 })).text).toBe("Growth ask (unspecified)");
    expect(describeEvent(row({ kind: "  " })).text).toBe("Growth ask (unspecified)");
    expect(describeEvent(row({})).text).toBe("Growth ask (unspecified)");
  });
  test("a well-formed kind still renders", () => {
    expect(describeEvent(row({ kind: "invite_friend" })).text).toBe("Growth ask (invite friend)");
  });
});
