import { describe, expect, it } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("directInviteVouch love-to form", () => {
  it("reads love-to like like-to", () => {
    expect(directInviteVouch("I'd love to invite my friend Sarah")).toEqual({ firstName: "Sarah", relationship: "friend" });
    expect(directInviteVouch("I would love to invite my friend Sarah")).toEqual({ firstName: "Sarah", relationship: "friend" });
    expect(directInviteVouch("I'd like to invite my friend Sarah")).toEqual({ firstName: "Sarah", relationship: "friend" });
  });
  it("controls: loving a different verb is not a vouch", () => {
    expect(directInviteVouch("I'd love to meet my friend Sarah")).toBeUndefined();
  });
});
