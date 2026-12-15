import { describe, expect, test } from "vitest";
import { friendsRosterVerified } from "../src/packs/friendship/rules.ts";

describe("eng-friends-roster-empty", () => {
  test("eng-friends-roster-empty", () => {
    expect(friendsRosterVerified({} as never, [])).toBe(false);
  });
});
