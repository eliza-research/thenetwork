import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (unanswered: unknown) => ({ type: "only_when_asked", at: 0, payload: { unanswered } }) as never;
describe("only-when-asked unanswered count in event lines", () => {
  test("a negative, missing, fractional, or non-finite count is not stated", () => {
    expect(describeEvent(row(-2)).text).toBe('Moved to "only when I ask"');
    expect(describeEvent(row(undefined)).text).toBe('Moved to "only when I ask"');
    expect(describeEvent(row(1.5)).text).toBe('Moved to "only when I ask"');
    expect(describeEvent(row(Number.NaN)).text).toBe('Moved to "only when I ask"');
    expect(describeEvent(row(Number.POSITIVE_INFINITY)).text).toBe('Moved to "only when I ask"');
  });
  test("a real count is still stated", () => {
    expect(describeEvent(row(0)).text).toBe('Moved to "only when I ask" after 0 unanswered');
    expect(describeEvent(row(3)).text).toBe('Moved to "only when I ask" after 3 unanswered');
  });
});
