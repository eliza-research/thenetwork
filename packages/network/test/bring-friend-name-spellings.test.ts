import { expect, test } from "vitest";
import { parseBringAFriendCommand } from "../src/network.ts";

test("a named bring-a-friend request reads ordinary name spellings", () => {
  expect(parseBringAFriendCommand("bring my friend mary-jane")).toEqual({ friendName: "Mary-Jane", relationship: "friend" });
  expect(parseBringAFriendCommand("Can I bring my cousin o'brien?")).toEqual({ friendName: "O'Brien", relationship: "family" });
  expect(parseBringAFriendCommand("add my coworker josé")).toEqual({ friendName: "José", relationship: "coworker" });
  expect(parseBringAFriendCommand("+1 my sister ANNA")).toEqual({ friendName: "Anna", relationship: "family" });
});

test("a bring-a-friend request without a name stays unnamed", () => {
  expect(parseBringAFriendCommand("bring my friend tomorrow")).toEqual({});
  expect(parseBringAFriendCommand("Can I bring my friend please?")).toEqual({});
  expect(parseBringAFriendCommand("Can I bring my friend to dinner?")).toEqual({});
  expect(parseBringAFriendCommand("bring my friend from work")).toEqual({});
  expect(parseBringAFriendCommand("bring my friend by myself")).toEqual({});
  expect(parseBringAFriendCommand("Bring my friend Maya")).toEqual({ friendName: "Maya", relationship: "friend" });
  expect(parseBringAFriendCommand("Don't bring my friend mary")).toBeUndefined();
});
