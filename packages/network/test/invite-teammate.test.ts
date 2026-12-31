import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("invite vouch for a teammate", () => {
  test("a named teammate starts an invite draft", () => {
    expect(directInviteVouch("Invite my teammate Rosa")).toEqual({ firstName: "Rosa", relationship: "friend" });
    expect(directInviteVouch("Invite my team mate Rosa")).toEqual({ firstName: "Rosa", relationship: "friend" });   
      expect(directInviteVouch("Invite my team-mate Rosa")).toEqual({ firstName: "Rosa", relationship: "friend" });
    expect(directInviteVouch("Send me an invite link for my teammate Rosa")).toEqual({ firstName: "Rosa", relationship: "friend" });
  });
  test("a third-person or unnamed teammate stays unread", () => {
    expect(directInviteVouch("Invite her teammate Rosa")).toBeUndefined();
    expect(directInviteVouch("Invite my teammate")).toBeUndefined();
  });
});
