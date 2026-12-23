import { describe, expect, test } from "vitest";
import { parseBringAFriendCommand } from "../src/network.ts";

describe("bring-a-friend possessive object", () => {
  test("a named friend's object is not a bring-a-friend request", () => {
    expect(parseBringAFriendCommand("Can I bring my friend Maya's camera?")).toBeUndefined();
    expect(parseBringAFriendCommand("Can I bring my friend Maya’s camera?")).toBeUndefined();
    expect(parseBringAFriendCommand("Can I add my sister Maya's dog?")).toBeUndefined();
    expect(parseBringAFriendCommand("+1 Maya's camera")).toBeUndefined();
    expect(parseBringAFriendCommand("Can I bring my friend's camera?")).toBeUndefined();
  });

  test("bringing the named friend still parses", () => {
    expect(parseBringAFriendCommand("Bring my friend Maya")).toEqual({ friendName: "Maya", relationship: "friend" });
    expect(parseBringAFriendCommand("Can I bring my friend Maya?")).toEqual({ friendName: "Maya", relationship: "friend" });
    expect(parseBringAFriendCommand("Can I bring my friend?")).toEqual({});
  });
});
