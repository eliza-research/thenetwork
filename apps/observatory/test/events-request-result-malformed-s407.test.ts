import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";

const row = (payload: Record<string, unknown>) => ({ type: "request_result", at: 0, actor_id: "m1", payload }) as never;

describe("request_result counts in event lines", () => {
  test("a malformed hours value is not stated", () => {
    expect(describeEvent(row({ outcome: "booked", hours: {} })).text).toBe("Request booked");
    expect(describeEvent(row({ outcome: "fulfilled", hours: "soon" })).text).toBe("Request fulfilled");
    expect(describeEvent(row({ outcome: "booked", hours: -2 })).text).toBe("Request booked");
  });
  test("a malformed candidate count is not stated", () => {
    expect(describeEvent(row({ outcome: "probing", candidates: {} })).text).toBe("Request: checking candidates");
    expect(describeEvent(row({ outcome: "probing", candidates: 1.5 })).text).toBe("Request: checking candidates");
  });
  test("well-formed counts still render", () => {
    expect(describeEvent(row({ outcome: "booked", hours: 2.5 })).text).toBe("Request booked in 2.5h");
    expect(describeEvent(row({ outcome: "probing", candidates: 3 })).text).toBe("Request: checking 3 candidates");
  });
});
