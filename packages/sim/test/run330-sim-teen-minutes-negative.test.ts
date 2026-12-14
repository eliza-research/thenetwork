import { describe, expect, test } from "vitest";
import { teenMinutesAllowed } from "../src/teen.ts";

describe("sim-teen-minutes-negative", () => {
  test("sim-teen-minutes-negative", () => {
    expect(teenMinutesAllowed(600, -60)).toBe(false); expect(teenMinutesAllowed(600, 0)).toBe(false); expect(teenMinutesAllowed(Number.NaN, 60)).toBe(false);
    expect(teenMinutesAllowed(600, 60)).toBe(true); expect(teenMinutesAllowed(600, 541)).toBe(false); expect(teenMinutesAllowed(599, 60)).toBe(false);
  });
});
