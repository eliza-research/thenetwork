import { describe, expect, test } from "vitest";
import { v14Of } from "../src/apps/friends/metrics.ts";

describe("sim-v14-duplicate-ids", () => {
  test("sim-v14-duplicate-ids", () => {
    expect(v14Of(["a", "a", "b"] as never[], new Map([["a", [14]]] as never), 14)).toBe(0.5);
    expect(v14Of(["a", "b"] as never[], new Map([["a", [14]]] as never), 14)).toBe(0.5);
  });
});
