import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "review_queued", at: 0, payload }) as never;
describe("review-queued rerolled flag in event lines", () => {
  test("a malformed or missing rerolled flag reads as unknown, not re-rolled or first queueing", () => {
    expect(describeEvent(row({ origin: "engine", rerolled: "false" })).text).toContain("Queued (whether re-rolled is unknown) for review");
    expect(describeEvent(row({ origin: "engine", rerolled: {} })).text).toContain("Queued (whether re-rolled is unknown) for review");
    expect(describeEvent(row({ origin: "engine" })).text).toContain("Queued (whether re-rolled is unknown) for review");
  });
  test("recorded re-rolled and first queueing still render", () => {
    expect(describeEvent(row({ origin: "engine", rerolled: true })).text).toContain("Re-rolled and queued for review");
    expect(describeEvent(row({ origin: "engine", rerolled: false })).text).toContain("Queued for review");
  });
});
