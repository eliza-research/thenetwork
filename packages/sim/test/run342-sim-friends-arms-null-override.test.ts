import { describe, expect, test } from "vitest";
import { friendsArms } from "../src/apps/friends/arms.ts";

describe("sim-friends-arms-null-override", () => {
  test("sim-friends-arms-null-override", () => {
    { const arms = friendsArms(null as never); expect(arms.pack).toBeDefined(); expect(arms.random).toBeDefined(); }
    { expect(Object.keys(friendsArms())).toContain("pack-teen"); }
  });
});
