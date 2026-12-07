import { describe, expect, test } from "vitest";
import type { TimeOption } from "@thenetwork/core";
import { parseFriendsPlanTimeReply } from "../src/friends-plan-time-choice.ts";

const sat11 = Date.UTC(2026, 10, 21, 11, 0, 0);
const sun11 = Date.UTC(2026, 10, 22, 11, 0, 0);
const sat14 = Date.UTC(2026, 10, 21, 14, 0, 0);
const offered: TimeOption[] = [
  { key: "a", label: "Saturday 11am", start: sat11, end: sat11 + 2 * 3600_000 },
  { key: "b", label: "Sunday 11am", start: sun11, end: sun11 + 2 * 3600_000 },
  { key: "c", label: "Saturday 2pm", start: sat14, end: sat14 + 2 * 3600_000 },
];
const ctx = { now: Date.UTC(2026, 10, 16, 19, 0, 0), tz: "America/New_York" };
const windowOf = (key: string) => {
  const option = offered.find(o => o.key === key)!;
  return { start: option.start, end: option.end };
};

describe("friends plan probe thanks-head reply", () => {
  test("a thanks-headed key picks the offered time", () => {
    expect(parseFriendsPlanTimeReply("thanks, a", offered, ctx)).toEqual({ answer: "yes", picks: [windowOf("a")] });
    expect(parseFriendsPlanTimeReply("thank you, b", offered, ctx)).toEqual({ answer: "yes", picks: [windowOf("b")] });
    expect(parseFriendsPlanTimeReply("thanks, c", offered, ctx)).toEqual({ answer: "yes", picks: [windowOf("c")] });
    expect(parseFriendsPlanTimeReply("thanks so much, a", offered, ctx)).toEqual({ answer: "yes", picks: [windowOf("a")] });
    expect(parseFriendsPlanTimeReply("thank you so much, a", offered, ctx)).toEqual({ answer: "yes", picks: [windowOf("a")] });
    expect(parseFriendsPlanTimeReply("thank you very much, b", offered, ctx)).toEqual({ answer: "yes", picks: [windowOf("b")] });
    expect(parseFriendsPlanTimeReply("thank you a lot, c", offered, ctx)).toEqual({ answer: "yes", picks: [windowOf("c")] });
    expect(parseFriendsPlanTimeReply("thx, b", offered, ctx)).toEqual({ answer: "yes", picks: [windowOf("b")] });
  });

  test("a thanks-headed key list, option and named time pick the offered times", () => {
    expect(parseFriendsPlanTimeReply("thanks, a or b", offered, ctx)).toEqual({ answer: "yes", picks: [windowOf("a"), windowOf("b")] });
    expect(parseFriendsPlanTimeReply("thanks, option a", offered, ctx)).toEqual({ answer: "yes", picks: [windowOf("a")] });
    expect(parseFriendsPlanTimeReply("thanks, the first one", offered, ctx)).toEqual({ answer: "yes", picks: [windowOf("a")] });
    expect(parseFriendsPlanTimeReply("thanks, saturday 11am", offered, ctx)).toEqual({ answer: "yes", picks: [windowOf("a")] });
    expect(parseFriendsPlanTimeReply("thanks, a works", offered, ctx)).toEqual({ answer: "yes", picks: [windowOf("a")] });
  });

  test.each(["either", "both", "any of those"])("courtesy preserves offered choices for %s", (choice) => {
    const options = offered.slice(0, 2);
    const expected = { answer: "yes", picks: [windowOf("a"), windowOf("b")] };
    expect(parseFriendsPlanTimeReply(choice, options, ctx)).toEqual(expected);
    expect(parseFriendsPlanTimeReply("thanks, " + choice, options, ctx)).toEqual(expected);
  });

  test("bare thanks, refusals, reports and hedges keep their reading", () => {
    expect(parseFriendsPlanTimeReply("thanks", offered, ctx)).toEqual({ answer: "unclear", picks: [] });
    expect(parseFriendsPlanTimeReply("thanks, none of those work", offered, ctx)).toEqual({ answer: "no", picks: [] });
    expect(parseFriendsPlanTimeReply("thanks, a doesn't work", offered, ctx)).toEqual({ answer: "no", picks: [] });
    expect(parseFriendsPlanTimeReply("she said thanks, a", offered, ctx)).toEqual({ answer: "unclear", picks: [] });
    expect(parseFriendsPlanTimeReply("thanks, maybe a", offered, ctx)).toEqual({ answer: "unclear", picks: [] });
    expect(parseFriendsPlanTimeReply("thanks, a?", offered, ctx)).toEqual({ answer: "unclear", picks: [] });
    expect(parseFriendsPlanTimeReply("a", offered, ctx)).toEqual({ answer: "yes", picks: [windowOf("a")] });
  });
});
