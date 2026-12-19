import { describe, expect, it } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("neighbor invite vouch", () => {
  it("reads a named neighbor like a named friend", () => {
    expect(directInviteVouch("Invite my neighbor Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
    expect(directInviteVouch("Invite my neighbour Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
    expect(directInviteVouch("Send me an invite link for my neighbor Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
    expect(directInviteVouch("Invite my friend Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
  });

  it("keeps third-person and refused neighbor invites unread", () => {
    expect(directInviteVouch("Invite her neighbor Ana")).toBeUndefined();
    expect(directInviteVouch("Don't invite my neighbor Ana")).toBeUndefined();
    expect(directInviteVouch("Invite my neighbor")).toBeUndefined();
  });
});
