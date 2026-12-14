import { describe, expect, test } from "vitest";
import { memberPaint } from "../web/graph.ts";

const member = (counters: { meetings: number; accepted: number; proposals: number }) =>
  ({ joined: true, counters }) as never;

describe("memberPaint activity alpha", () => {
  test("a negative or unreadable activity count paints at the floor, not below it or as NaN", () => {
    expect(memberPaint(member({ meetings: -10, accepted: 0, proposals: 0 }), "activity")).toEqual({ ink: "primary", alpha: 0.25 });
    expect(memberPaint(member({ meetings: Number.NaN, accepted: 0, proposals: 0 }), "activity")).toEqual({ ink: "primary", alpha: 0.25 });
  });

  test("ordinary activity keeps its alpha", () => {
    expect(memberPaint(member({ meetings: 0, accepted: 0, proposals: 0 }), "activity")).toEqual({ ink: "primary", alpha: 0.25 });
    expect(memberPaint(member({ meetings: 10, accepted: 0, proposals: 0 }), "activity")).toEqual({ ink: "primary", alpha: 1 });
  });
});
