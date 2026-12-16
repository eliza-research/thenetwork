import { describe, expect, test } from "vitest";
import { pairCircle } from "../src/group.ts";

describe("pairCircle self-pair", () => {
  test("the same member twice is not a pair circle", () => {
    const graph = {
      lane: "Friend",
      profiles: new Map([["u1", { standing: 50, ordinal: 0, uncertainty: 1 }]]),
      value: () => 500,
    };
    expect(pairCircle(graph as never, "u1", "u1")).toBeUndefined();
  });
});
