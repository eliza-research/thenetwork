import { describe, expect, it } from "vitest";
import { annoyance, unansweredInterruptions } from "../src/attention.ts";
const DAY = 86_400_000;
const entry = (repliedAt: number) => ({
  messageId: "m1", memberId: "a", at: 10 * DAY, kind: "digest",
  itemIds: [], countsAgainstCap: true, repliedAt, replyKind: "pick",
}) as never;
describe("reply before send", () => {
  it("does not lift the unanswered count or suppress annoyance", () => {
    const now = 20 * DAY;
    expect(unansweredInterruptions([entry(9 * DAY)], "a" as never, now)).toBe(1);
    expect(unansweredInterruptions([entry(10 * DAY + 1000)], "a" as never, now)).toBe(0);
    expect(annoyance([entry(9 * DAY)], "a" as never, now)).toBeGreaterThan(1);
  });
});
