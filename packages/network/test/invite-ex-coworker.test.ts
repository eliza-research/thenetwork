import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("invite-ex-coworker", () => {
  test("invite-ex-coworker", () => {
    expect(directInviteVouch("Invite my ex-coworker Maya")).toEqual({ firstName: "Maya", relationship: "coworker" });
    expect(directInviteVouch("Invite my coworker Maya")).toEqual({ firstName: "Maya", relationship: "coworker" });
  });
});
