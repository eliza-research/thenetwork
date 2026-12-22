import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (candidates: unknown) => ({ type: "request_result", at: 0, payload: { outcome: "probing", candidates } }) as never;
describe("request-result candidate count in event lines", () => {
  test("a negative, fractional, non-finite, or non-number count is not stated", () => {
    expect(describeEvent(row(-2)).text).toBe("Request: checking candidates");
    expect(describeEvent(row(1.5)).text).toBe("Request: checking candidates");
    expect(describeEvent(row(Number.NaN)).text).toBe("Request: checking candidates");
    expect(describeEvent(row(Number.POSITIVE_INFINITY)).text).toBe("Request: checking candidates");
    expect(describeEvent(row("3")).text).toBe("Request: checking candidates");
  });
  test("a real count is still stated", () => {
    expect(describeEvent(row(0)).text).toBe("Request: checking 0 candidates");
    expect(describeEvent(row(3)).text).toBe("Request: checking 3 candidates");
  });
});
