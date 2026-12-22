import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (picked: unknown) => ({ type: "time_answer", at: 0, payload: { memberId: "m1", picked } }) as never;
describe("picked time keys in event line", () => {
  test("the same picked key listed twice is stated once", () => {
    const e = describeEvent(row(["a", "a", "c"]));
    expect(e.detail?.picked).toBe("a, c");
    expect(e.text).toContain("picked a, c");
  });
});
