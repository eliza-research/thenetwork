import { describe, expect, it } from "bun:test";
import { inferInviteDepthFromRelationship } from "../src/invitation";

describe("inferInviteDepthFromRelationship — pals", () => {
  it('reads "pals" as knowing them well', () => {
    // "pal" is already a friend relationship, but the plural was not a
    // depth cue, so this used to fall through to "acquaintance".
    expect(inferInviteDepthFromRelationship("we are pals")).toBe("well");
    expect(inferInviteDepthFromRelationship("he's my pal")).toBe(
      "acquaintance",
    );
    expect(inferInviteDepthFromRelationship("a work colleague")).toBe(
      "acquaintance",
    );
  });
});
