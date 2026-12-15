import { describe, expect, test } from "vitest";
import { parseBringAFriendCommand } from "../src/network.ts";

describe("net-bring-friend-teammate", () => {
  test("net-bring-friend-teammate", () => {
    expect(parseBringAFriendCommand("bring my teammate Jo")).toEqual({ friendName: "Jo", relationship: "friend" });
    expect(parseBringAFriendCommand("bring my sister Jo")).toEqual({ friendName: "Jo", relationship: "family" });
  });
});
