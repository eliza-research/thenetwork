import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-relationship-capital", () => {
  test("net-invite-relationship-capital", () => {
    expect(directInviteVouch("Invite my Friend Alice")).toEqual({ firstName: "Alice", relationship: "friend" });
    expect(directInviteVouch("Invite my Best Friend Alice")).toEqual({ firstName: "Alice", relationship: "friend" });
    expect(directInviteVouch("Invite my friend Alice")).toEqual({ firstName: "Alice", relationship: "friend" });
    expect(directInviteVouch("Invite my friend alice")).toBeUndefined();
  });
});
