import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("invite-dorm-mate", () => {
  test("invite-dorm-mate", () => {
    expect(directInviteVouch("Invite my dorm mate Maya")).toEqual({ firstName: "Maya", relationship: "roommate" });
    expect(directInviteVouch("Invite my roommate Maya")).toEqual({ firstName: "Maya", relationship: "roommate" });
  });
});
