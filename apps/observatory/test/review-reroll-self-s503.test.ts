import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "review_decision", at: 0, payload }) as never;
const name = (id: string) => ({ m1: "Ana", m2: "Ben" })[id] ?? id;
describe("review reroll in event line", () => {
  test("a member re-rolled out and back in is no alternate, not their own replacement", () => {
    expect(describeEvent(row({ decision: "reroll", out: "m1", in: "m1" }), name).text)
      .toBe("Re-rolled: Ana out, no alternate (back to the engine)");
  });
  test("a real alternate is still named", () => {
    expect(describeEvent(row({ decision: "reroll", out: "m1", in: "m2" }), name).text)
      .toBe("Re-rolled: Ana out, Ben");
  });
});
