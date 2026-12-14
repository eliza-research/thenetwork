import { describe, expect, test } from "vitest";
import { ARMS } from "../src/apps/peon/arms.ts";

describe("peon arms", () => {
  test("cannot be mutated through the export", () => {
    expect(ARMS.keyword).toBeDefined();
    expect(Object.isFrozen(ARMS)).toBe(true);
    expect(Object.isFrozen(ARMS.keyword)).toBe(true);
    expect(() => { (ARMS as Record<string, unknown>).keyword = undefined; }).toThrow(TypeError);
  });
});
