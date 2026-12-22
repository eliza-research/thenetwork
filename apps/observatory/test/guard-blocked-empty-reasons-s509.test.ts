import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (reasons: unknown) => ({ type: "guard_blocked", at: 0, payload: { kind: "message", reasons } }) as never;
describe("empty leak-guard reasons in event lines", () => {
  test("an empty or blank reasons list is stated as leak, not as empty parentheses", () => {
    expect(describeEvent(row([])).text).toContain("(leak)");
    expect(describeEvent(row([" ", ""])).text).toContain("(leak)");
    expect(describeEvent(row(undefined)).text).toContain("(leak)");
  });
  test("named reasons are still stated, blank entries dropped", () => {
    expect(describeEvent(row(["contact:email", " "])).text).toContain("(contact:email)");
  });
});
