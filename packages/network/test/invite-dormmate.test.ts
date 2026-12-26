import { expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

test("a named dormmate invite starts a draft like a roommate invite", () => {
  expect(directInviteVouch("Invite my dormmate Rosa")).toEqual({ firstName: "Rosa", relationship: "roommate" });
  expect(directInviteVouch("Invite my dorm mate Rosa")).toEqual({ firstName: "Rosa", relationship: "roommate" });
  expect(directInviteVouch("Invite my roommate Rosa")).toEqual({ firstName: "Rosa", relationship: "roommate" });
  expect(directInviteVouch("Invite her dormmate Rosa")).toBeUndefined();
  expect(directInviteVouch("Invite my dormmate")).toBeUndefined();
});
