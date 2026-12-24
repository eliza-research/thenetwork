import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("invite vouch for a godmother", () => {
  test("a named godmother or godfather starts an invite draft", () => {
    expect(directInviteVouch("Invite my godmother Rosa")).toEqual({ firstName: "Rosa", relationship: "family" });
    expect(directInviteVouch("Invite my godfather Rosa")).toEqual({ firstName: "Rosa", relationship: "family" });
    expect(directInviteVouch("Send me an invite link for my godmother Rosa")).toEqual({ firstName: "Rosa", relationship: "family" });
  });
  test("a third-person or unnamed godmother stays unread", () => {
    expect(directInviteVouch("Invite her godmother Rosa")).toBeUndefined();
    expect(directInviteVouch("Invite my godmother")).toBeUndefined();
  });
});
