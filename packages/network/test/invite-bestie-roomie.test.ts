import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("directInviteVouch bestie and roomie", () => {
  test("reads a bestie vouch as a friend and a roomie vouch as a roommate", () => {
    expect(directInviteVouch("Invite my bestie Sarah")).toEqual({ firstName: "Sarah", relationship: "friend" });
    expect(directInviteVouch("Invite my roomie Sarah")).toEqual({ firstName: "Sarah", relationship: "roommate" });
    expect(directInviteVouch("Invite my friend Sarah")).toEqual({ firstName: "Sarah", relationship: "friend" });
    expect(directInviteVouch("Invite my roommate Sarah")).toEqual({ firstName: "Sarah", relationship: "roommate" });
  });

  test("a nameless bestie or roomie request stays unread", () => {
    expect(directInviteVouch("Invite my bestie please")).toBeUndefined();
    expect(directInviteVouch("Invite my roomie tomorrow")).toBeUndefined();
  });
});
