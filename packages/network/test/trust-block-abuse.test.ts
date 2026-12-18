// Block abuse is a rolling-window rule, not a one-time tripwire
// (packages/network/src/trust.ts, "Three strangers blocked in 14 days is
// block abuse"). Before the fix, only the block that took the 14-day count
// to exactly three was flagged: a member who blocked a fourth, fifth or
// sixth stranger in the same window scored nothing more, and a member who
// blocked a new stranger every few days kept the window full, so the count
// never fell back to exactly three and the abuse was never flagged again.
import { describe, expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { Trust } from "../src/trust.ts";

const START = Date.UTC(2026, 11, 1);
const at = (day: number) => START + day * DAY;
const abuse = (t: Trust, id: string) => t.get(id as never).events.filter(e => e.kind === "block_abuse");

describe("trust block abuse", () => {
  test("three strangers blocked in 14 days is block abuse", () => {
    const t = new Trust();
    t.block("m1" as never, at(0), { target: "s1" as never });
    t.block("m1" as never, at(1), { target: "s2" as never });
    t.block("m1" as never, at(2), { target: "s3" as never });
    expect(t.get("m1" as never).score).toBe(2);
    expect(abuse(t, "m1")).toHaveLength(1);
    expect(t.level("m1" as never)).toBe("ok");
  });

  test("every further stranger blocked while the count stays at three or more is abuse too", () => {
    const t = new Trust();
    for (let i = 0; i < 6; i++) t.block("m1" as never, at(i), { target: `s${i}` as never });
    expect(t.get("m1" as never).score).toBe(8);
    expect(abuse(t, "m1")).toHaveLength(4);
    expect(t.level("m1" as never)).toBe("hold");
  });

  test("a member who keeps blocking strangers is flagged again and again", () => {
    const t = new Trust();
    for (let i = 0; i < 11; i++) t.block("m1" as never, at(i * 3), { target: `s${i}` as never });
    expect(t.get("m1" as never).score).toBe(18);
    expect(abuse(t, "m1")).toHaveLength(9);
  });

  test("blocking the same stranger twice counts once; blocking people met never counts", () => {
    const t = new Trust();
    t.block("m1" as never, at(0), { target: "s1" as never });
    t.block("m1" as never, at(1), { target: "s1" as never });
    expect(t.get("m1" as never).blocksMade).toHaveLength(1);
    for (let i = 0; i < 5; i++) t.block("m2" as never, at(i), { target: `s${i}` as never, met: true });
    expect(t.get("m2" as never).score).toBe(0);
    expect(abuse(t, "m2")).toHaveLength(0);
  });

  test("fewer than three strangers, or three spread over more than 14 days, is not abuse", () => {
    const t = new Trust();
    t.block("m1" as never, at(0), { target: "s1" as never });
    t.block("m1" as never, at(1), { target: "s2" as never });
    expect(t.get("m1" as never).score).toBe(0);
    const u = new Trust();
    u.block("m1" as never, at(0), { target: "s1" as never });
    u.block("m1" as never, at(10), { target: "s2" as never });
    u.block("m1" as never, at(20), { target: "s3" as never });
    expect(u.get("m1" as never).score).toBe(0);
  });
});
