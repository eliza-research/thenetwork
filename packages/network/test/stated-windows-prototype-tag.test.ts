import { describe, expect, test } from "vitest";
import { statedWindows } from "../src/plans.ts";

// Monday 2026-10-05, noon in New York.
const now = Date.UTC(2026, 9, 5, 16);

describe("stated windows from availability tags", () => {
  test("a tag naming a prototype member is not a part of the day", () => {
    expect(statedWindows(["constructor:Sat"], now)).toBeUndefined();
    expect(statedWindows(["toString:Sat"], now)).toBeUndefined();
    expect(statedWindows(["__proto__:Sat"], now)).toBeUndefined();
  });

  test("a tag with extra segments is not an availability tag", () => {
    expect(statedWindows(["evening:Sat:extra"], now)).toBeUndefined();
  });

  test("a real tag still expands to its window", () => {
    const stated = statedWindows(["evening:Sat"], now);
    expect(stated?.windows).toHaveLength(1);
    expect(stated!.windows[0]!.end).toBeGreaterThan(stated!.windows[0]!.start);
    expect(stated!.windows[0]!.start).toBeGreaterThan(now);
  });
});
