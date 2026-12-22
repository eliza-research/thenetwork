import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (reasons: unknown) => ({ type: "guard_blocked", at: 0, payload: { kind: "message", reasons, fallback: true } }) as never;
describe("guard-blocked reasons in event lines", () => {
  test("the same leak-guard reason listed twice is stated once", () => {
    const e = describeEvent(row(["phone", "phone", "email"]));
    expect(e.text).toBe("Leak guard stopped a message (phone, email): a generic replacement was prepared");
    expect(e.detail?.reasons).toBe("phone,email");
  });
});
