import { describe, expect, test } from "vitest";
import { CANARY_TRAFFIC_STAGES } from "../src/self-evolution.ts";

describe("corp-canary-stages-frozen", () => {
  test("corp-canary-stages-frozen", () => {
    expect(Object.isFrozen(CANARY_TRAFFIC_STAGES)).toBe(true); expect(() => { (CANARY_TRAFFIC_STAGES as unknown as number[]).push(200); }).toThrow();
    expect([...CANARY_TRAFFIC_STAGES]).toEqual([1, 10, 50, 100]);
  });
});
