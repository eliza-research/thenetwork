import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "trust", at: 0, payload }) as never;
describe("trust event line", () => {
  test("a trust level restated at the same level stays, not moves to itself", () => {
    expect(describeEvent(row({ from: "ok", to: "OK", why: "check" })).text).toBe("Trust stays OK (check)");
  });
  test("a real trust change still reads as a move", () => {
    expect(describeEvent(row({ from: "ok", to: "watch", why: "check" })).text).toBe("Trust OK \u2192 WATCH (check)");
  });
});
