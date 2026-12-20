import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "matching_switch", at: 0, payload }) as never;
describe("matching-switch actor in event lines", () => {
  test("a malformed actor is not stated", () => {
    expect(describeEvent(row({ on: true, actor: {} })).text).toBe("Proactive matching turned on");
    expect(describeEvent(row({ on: false, actor: ["staff"] })).text).toBe("Proactive matching turned off");
    expect(describeEvent(row({ on: true, actor: 7 })).text).toBe("Proactive matching turned on");
    expect(describeEvent(row({ on: true, actor: "  " })).text).toBe("Proactive matching turned on");
    expect(describeEvent(row({ on: true })).text).toBe("Proactive matching turned on");
  });
  test("a well-formed actor still renders", () => {
    expect(describeEvent(row({ on: false, actor: "staff-1" })).text).toBe("Proactive matching turned off by staff-1");
  });
});
