import { describe, expect, test } from "vitest";
import { friendshipGeo, friendshipPack } from "../src/packs/friendship/index.ts";

describe("friendship geo model and pack", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(friendshipGeo)).toBe(true);
    expect(Object.isFrozen(friendshipPack)).toBe(true);
  });
});
