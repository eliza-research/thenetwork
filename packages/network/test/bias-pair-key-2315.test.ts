import { describe, expect, test } from "vitest";
import { biasRows } from "../service/bias.ts";

const now = Date.UTC(2026, 11, 18);
const member = (id: string) => ({ id, age: 30, joinedAt: now - 60 * 86_400_000, tags: [] });
const held = (participants: string[]) => ({ participants, stage: "done", createdAt: now - 86_400_000, meetingAt: now - 86_400_000 });

describe("biasRows second dates", () => {
  test("a pipe inside one member id does not forge another pair", () => {
    const rows = biasRows([member("a|b"), member("c"), member("a"), member("b|c")],
      [held(["a|b", "c"]), held(["a|b", "c"]), held(["a", "b|c"])], now);
    expect(rows.map(r => r.secondDates)).toEqual([1, 1, 0, 0]);
  });
  test("the same member twice in one opportunity is not a pair that met again", () => {
    const rows = biasRows([member("rae")], [held(["rae", "rae"]), held(["rae", "rae"])], now);
    expect(rows[0]?.secondDates).toBe(0);
  });
});
