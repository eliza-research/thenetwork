import { describe, expect, test } from "vitest";
import { FRIENDS_PINNED } from "./friends.ts";

describe("pinned friends sim plan", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(FRIENDS_PINNED)).toBe(true);
    expect(Object.isFrozen(FRIENDS_PINNED.seeds)).toBe(true);
  });
});
