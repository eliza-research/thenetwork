import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "invite", at: 0, payload }) as never;
describe("invite new member in event lines", () => {
  test("a malformed new member id is not stated as joined", () => {
    expect(describeEvent(row({ newMemberId: {} })).text).toBe("Invited a friend (they did not join)");
    expect(describeEvent(row({ newMemberId: ["m1"] })).text).toBe("Invited a friend (they did not join)");
    expect(describeEvent(row({ newMemberId: 7 })).text).toBe("Invited a friend (they did not join)");
    expect(describeEvent(row({ newMemberId: "  " })).text).toBe("Invited a friend (they did not join)");
    expect(describeEvent(row({})).text).toBe("Invited a friend (they did not join)");
  });
  test("a well-formed new member id still renders", () => {
    expect(describeEvent(row({ newMemberId: "m1" })).text).toBe("Invited a friend (m1 joined)");
  });
});
