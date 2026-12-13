import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("direct invite vouch activity partners", () => {
  test("dog park friend and climbing/running partner keep the friend relationship", () => {
    expect(directInviteVouch("Invite my dog park friend Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
    expect(directInviteVouch("Invite my climbing partner Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
    expect(directInviteVouch("Invite my running partner Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
    expect(directInviteVouch("Invite my friend Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
  });
});
