import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "meeting_scheduled", at: 0, payload }) as never;
describe("meeting scheduled event line", () => {
  test("a meeting moved to the same instant is scheduled, not rescheduled to itself", () => {
    expect(describeEvent(row({ previousAt: 1767225600000, at: 1767225600000 })).text)
      .toBe("Meeting scheduled");
  });
  test("a real move still reads as rescheduled", () => {
    expect(describeEvent(row({ previousAt: 1767225600000, at: 1767312000000 })).text)
      .toContain("Meeting rescheduled:");
  });
});
