import { describe, expect, test } from "vitest";
import { ARMS } from "../src/apps/peon/arms.ts";

describe("sim-peon-arms-frozen", () => {
  test("sim-peon-arms-frozen", () => {
    expect(Object.isFrozen(ARMS)).toBe(true);
    expect(ARMS.pack.name).toBe("peon-pack"); expect(ARMS.oracle).toBeTruthy(); expect(Object.isFrozen(ARMS.pack)).toBe(true); expect(Object.isFrozen(ARMS.oracle)).toBe(true);
  });
});
