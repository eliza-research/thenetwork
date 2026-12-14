import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("invite-hiking-buddy", () => {
  test("invite-hiking-buddy", () => {
    expect(directInviteVouch("Invite my hiking buddy Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
    expect(directInviteVouch("Invite my friend Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
  });
});
