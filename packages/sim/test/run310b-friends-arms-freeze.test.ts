import { describe, expect, test } from "vitest";
import { ARMS } from "../src/apps/friends/arms.ts";

describe("friends sim arms", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(ARMS)).toBe(true);
  });
});
