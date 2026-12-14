import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("invite-skiing-buddy", () => {
  test("invite-skiing-buddy", () => {
    expect(directInviteVouch("Invite my skiing buddy Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
    expect(directInviteVouch("Invite my friend Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
  });
});
