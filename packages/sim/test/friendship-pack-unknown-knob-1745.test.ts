import { describe, expect, test } from "vitest";
import { friendshipPackMatcher } from "../src/apps/friendship/packMatcher.ts";

describe("friendship pack matcher options", () => {
  test("unknown top-level, policy and plans knobs are refused by name", () => {
    expect(() => friendshipPackMatcher({ polciy: {} } as never)).toThrow(/polciy/);
    expect(() => friendshipPackMatcher({ policy: { crewz: false } } as never)).toThrow(/crewz/);
    expect(() => friendshipPackMatcher({ pcfg: { tableOptionz: 3 } } as never)).toThrow(/tableOptionz/);
  });
  test("known knobs still build a matcher", () => {
    expect(friendshipPackMatcher({ name: "pack-x", policy: { crews: false } }).name).toBe("pack-x");
    expect(friendshipPackMatcher().name).toBe("friendship-pack");
  });
});
