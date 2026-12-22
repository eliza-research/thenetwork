import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (hours: unknown) => ({ type: "request_result", at: 0, payload: { outcome: "booked", hours } }) as never;
describe("request-result hours in event lines", () => {
  test("a negative, missing, or non-finite hour count is not stated", () => {
    expect(describeEvent(row(-2)).text).toBe("Request booked");
    expect(describeEvent(row(undefined)).text).toBe("Request booked");
    expect(describeEvent(row(Number.NaN)).text).toBe("Request booked");
    expect(describeEvent(row(Number.POSITIVE_INFINITY)).text).toBe("Request booked");
  });
  test("a real hour count is still stated", () => {
    expect(describeEvent(row(0)).text).toBe("Request booked in 0h");
    expect(describeEvent(row(1.5)).text).toBe("Request booked in 1.5h");
    expect(describeEvent(row(3)).text).toBe("Request booked in 3h");
  });
});
