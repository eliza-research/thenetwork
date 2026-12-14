import { describe, expect, it } from "bun:test";
import { inferInviteDepthFromRelationship } from "./invitation";

describe("invite depth from relationship wording", () => {
  it('reads "homies" as well-known', () => {
    expect(inferInviteDepthFromRelationship("we are homies")).toBe("well");
    expect(inferInviteDepthFromRelationship("homies from way back")).toBe(
      "well",
    );
  });

  it('does not read negated "homies" as well-known', () => {
    expect(inferInviteDepthFromRelationship("we are not homies")).toBe(
      "met",
    );
    expect(inferInviteDepthFromRelationship("never homies, just met")).toBe(
      "met",
    );
  });
});
