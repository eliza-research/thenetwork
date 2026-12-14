import { describe, expect, test } from "vitest";
import { EventQueue } from "../src/scheduler.ts";

describe("sim-eventqueue-nan-at", () => {
  test("sim-eventqueue-nan-at", () => {
    const q = new EventQueue();
    expect(() => q.push(NaN, "x", null)).toThrow(RangeError);
    q.push(5, "b", null); q.push(1, "a", null); expect(q.pop()?.kind).toBe("a");
  });
});
