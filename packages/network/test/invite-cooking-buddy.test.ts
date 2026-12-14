import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("invite-cooking-buddy", () => {
  test("invite-cooking-buddy", () => {
    expect(directInviteVouch("Invite my cooking buddy Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
    expect(directInviteVouch("Invite my friend Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
  });
});
