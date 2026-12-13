import { describe, expect, test } from "vitest";
import { FRIENDSHIP_GENERATORS, FRIENDS_GENERATORS } from "../src/packs/friendship/generators.ts";

describe("FRIENDSHIP_GENERATORS freeze", () => {
  test("the generator list and its entries are frozen", () => {
    expect(Object.isFrozen(FRIENDSHIP_GENERATORS)).toBe(true);
    expect(Object.isFrozen(FRIENDSHIP_GENERATORS[0])).toBe(true);
    expect(FRIENDS_GENERATORS).toBe(FRIENDSHIP_GENERATORS);
    expect(() => (FRIENDSHIP_GENERATORS as unknown as unknown[]).push({})).toThrow();
    expect(FRIENDSHIP_GENERATORS.map((g) => g.name)).toEqual(["same_table_again", "friend_circle", "activity_partner"]);
  });
});
