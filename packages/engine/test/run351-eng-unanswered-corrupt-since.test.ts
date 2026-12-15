import { describe, expect, test } from "vitest";
import { unansweredInterruptions } from "../src/attention.ts";

describe("eng-unanswered-corrupt-since", () => {
  test("eng-unanswered-corrupt-since", () => {
    const now = 100 * 24 * 3600 * 1000;
    const entry = { messageId: "a", memberId: "m1", at: now - 80 * 3600 * 1000, kind: "digest", itemIds: [], countsAgainstCap: true } as never;
    expect(unansweredInterruptions([entry], "m1" as never, now, undefined, Number.NaN)).toBe(1);
    expect(unansweredInterruptions([entry], "m1" as never, now, undefined, now)).toBe(0);
  });
});
