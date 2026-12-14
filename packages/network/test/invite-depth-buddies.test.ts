import { describe, expect, it } from "bun:test";
import { inferInviteDepthFromRelationship } from "../src/invitation";

describe("inferInviteDepthFromRelationship — buddies", () => {
  it('reads "buddies" as knowing them well', () => {
    // "buddy" is already a friend relationship, but the plural was not a
    // depth cue, so this used to fall through to "acquaintance".
    expect(inferInviteDepthFromRelationship("we are buddies")).toBe("well");
    expect(inferInviteDepthFromRelationship("he's my buddy")).toBe(
      "acquaintance",
    );
    expect(inferInviteDepthFromRelationship("a work colleague")).toBe(
      "acquaintance",
    );
  });
});
