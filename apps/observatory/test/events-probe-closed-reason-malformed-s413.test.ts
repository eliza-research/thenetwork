import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "probe_closed", at: 0, actor_id: "m1", payload }) as never;
describe("probe-closed reason in event lines", () => {
  test("a malformed reason reads as not sent", () => {
    expect(describeEvent(row({ reason: {} })).text).toBe("Check closed: not sent");
    expect(describeEvent(row({ reason: ["x"] })).text).toBe("Check closed: not sent");
    expect(describeEvent(row({ reason: 7 })).text).toBe("Check closed: not sent");
    expect(describeEvent(row({ reason: "  " })).text).toBe("Check closed: not sent");
    expect(describeEvent(row({})).text).toBe("Check closed: not sent");
  });
  test("a well-formed reason still renders", () => {
    expect(describeEvent(row({ reason: "no_reply" })).text).toBe("Check closed: no reply");
  });
});
