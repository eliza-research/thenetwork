import { expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

// A qualified sibling-in-law ("my older sister-in-law Ana") is the same
// family vouch as "my older sister Ana" and "my sister-in-law Ana", both
// of which already read; the qualifier lookahead required a space right
// after "sister"/"brother", so the in-law form was not read as a vouch.
test("directInviteVouch reads a qualified sibling-in-law as family", () => {
  expect(directInviteVouch("Invite my older sister-in-law Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  expect(directInviteVouch("Invite my younger brother-in-law Ben")).toEqual({ firstName: "Ben", relationship: "family" });
  expect(directInviteVouch("Invite my twin sister in law Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  expect(directInviteVouch("Don't invite my older sister-in-law Ana.")).toBeUndefined();
  expect(directInviteVouch("My older sister-in-law Ana would love this.")).toBeUndefined();
});
