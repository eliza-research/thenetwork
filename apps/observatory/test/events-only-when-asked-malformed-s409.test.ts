import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";

const row = (payload: Record<string, unknown>) => ({ type: "only_when_asked", at: 0, actor_id: "m1", payload }) as never;

describe("only_when_asked count in event lines", () => {
  test("a malformed unanswered count is not stated", () => {
    expect(describeEvent(row({ unanswered: {} })).text).toBe('Moved to "only when I ask"');
    expect(describeEvent(row({ unanswered: "soon" })).text).toBe('Moved to "only when I ask"');
    expect(describeEvent(row({ unanswered: -2 })).text).toBe('Moved to "only when I ask"');
    expect(describeEvent(row({ unanswered: 1.5 })).text).toBe('Moved to "only when I ask"');
    expect(describeEvent(row({})).text).toBe('Moved to "only when I ask"');
  });
  test("a well-formed count still renders", () => {
    expect(describeEvent(row({ unanswered: 3 })).text).toBe('Moved to "only when I ask" after 3 unanswered');
    expect(describeEvent(row({ unanswered: 0 })).text).toBe('Moved to "only when I ask" after 0 unanswered');
  });
});
