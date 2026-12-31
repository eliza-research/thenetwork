import { describe, expect, it } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("named roomie invite", () => {
  it("reads a named roomie like a named roommate", () => {
    expect(directInviteVouch("Invite my roomie Rosa")).toEqual({
      firstName: "Rosa",
      relationship: "roommate",
    });
    expect(directInviteVouch("Invite my roommate Rosa")).toEqual({
      firstName: "Rosa",
      relationship: "roommate",
    });
  });

  it("keeps third-person and unnamed forms unread", () => {
    expect(directInviteVouch("Invite her roomie Rosa")).toBeUndefined();
    expect(directInviteVouch("Invite my roomie")).toBeUndefined();
  });
});
