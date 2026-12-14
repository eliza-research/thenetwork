import { describe, expect, test } from "vitest";
import { ARMS } from "../src/apps/friends/arms.ts";

describe("sim-friends-arms-frozen", () => {
  test("sim-friends-arms-frozen", () => {
    expect(Object.isFrozen(ARMS)).toBe(true);
    expect(ARMS.pack).toBeTruthy(); expect(ARMS.random).toBeTruthy();
  });
});
