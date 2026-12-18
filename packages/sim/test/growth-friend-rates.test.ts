import { describe, expect, test } from "vitest";
import { friendFactory } from "../harness/growth.ts";
import type { Persona } from "../src/index.ts";

const inviter = {
  id: "host",
  routine: { homeArea: "Greenpoint" },
  hidden: { interests: [] },
  relationships: [],
} as unknown as Persona;

describe("friendFactory option ranges", () => {
  test("a negative join window does not schedule the friend before the invite", () => {
    const spawn = friendFactory({ seed: 7, joinRate: 1, badActorRate: 0, joinDays: [-5, -1] });
    const friend = spawn(inviter, "Maya", 1);
    expect(friend).toBeDefined();
    expect(friend!.joinDelayMs).toBeGreaterThanOrEqual(0);
  });

  test("a non-finite join window falls back instead of a NaN delay", () => {
    const spawn = friendFactory({ seed: 7, joinRate: 1, badActorRate: 0, joinDays: [Number.NaN, 4] });
    const friend = spawn(inviter, "Maya", 2);
    expect(friend).toBeDefined();
    expect(Number.isFinite(friend!.joinDelayMs)).toBe(true);
    expect(friend!.joinDelayMs).toBeGreaterThanOrEqual(0);
  });

  test("rates outside [0, 1] clamp to the documented share", () => {
    const never = friendFactory({ seed: 7, joinRate: -1, badActorRate: 0 });
    expect(never(inviter, "Maya", 3)).toBeUndefined();
    const always = friendFactory({ seed: 7, joinRate: 2, badActorRate: 0, joinDays: [0, 0] });
    expect(always(inviter, "Maya", 4)).toBeDefined();
  });
});
