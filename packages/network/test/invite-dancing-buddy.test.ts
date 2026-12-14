import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("invite-dancing-buddy", () => {
  test("invite-dancing-buddy", () => {
    expect(directInviteVouch("Invite my dancing buddy Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
    expect(directInviteVouch("Invite my friend Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
  });
});
