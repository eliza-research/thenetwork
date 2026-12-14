import { describe, expect, test } from "vitest";
import { CANARY_TRAFFIC_STAGES } from "../src/self-evolution.ts";

describe("canary traffic stages", () => {
  test("cannot be mutated through the export", () => {
    expect(CANARY_TRAFFIC_STAGES).toEqual([1, 10, 50, 100]);
    expect(Object.isFrozen(CANARY_TRAFFIC_STAGES)).toBe(true);
    expect(() => (CANARY_TRAFFIC_STAGES as unknown as number[]).push(1000)).toThrow(TypeError);
  });
});
