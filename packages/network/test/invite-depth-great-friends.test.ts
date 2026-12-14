import { describe, expect, it } from "bun:test";
import { inferInviteDepthFromRelationship } from "../src/invitation";

describe("inferInviteDepthFromRelationship — great friends", () => {
  it('reads "great friends" as knowing them well', () => {
    // "great" on its own is not a depth cue, so this used to fall through
    // to "acquaintance" — yet nobody calls an acquaintance a great friend.
    expect(inferInviteDepthFromRelationship("we are great friends")).toBe("well");
    expect(inferInviteDepthFromRelationship("she's a great friend of mine")).toBe(
      "acquaintance",
    );
    expect(inferInviteDepthFromRelationship("a great colleague")).toBe(
      "acquaintance",
    );
  });
});
