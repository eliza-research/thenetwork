import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("invite vouch for a classmate", () => {
  test("a named classmate or schoolmate starts an invite draft", () => {
    expect(directInviteVouch("Invite my classmate Rosa")).toEqual({ firstName: "Rosa", relationship: "friend" });
    expect(directInviteVouch("Invite my schoolmate Rosa")).toEqual({ firstName: "Rosa", relationship: "friend" });
    expect(directInviteVouch("Send me an invite link for my classmate Rosa")).toEqual({ firstName: "Rosa", relationship: "friend" });
  });
  test("a third-person or unnamed classmate stays unread", () => {
    expect(directInviteVouch("Invite her classmate Rosa")).toBeUndefined();
    expect(directInviteVouch("Invite my classmate")).toBeUndefined();
  });
});
