import { expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

test.each(["sibling", "older sibling", "younger sibling", "twin sibling", "step-sibling", "half sibling"])(
  "recognizes a family invite for a %s",
  relation => {
    expect(directInviteVouch("Invite my " + relation + " Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  },
);

test("keeps a negated sibling invite unread, like sister", () => {
  expect(directInviteVouch("Don't invite my sibling Ana")).toBeUndefined();
  expect(directInviteVouch("Invite my sibling")).toBeUndefined();
});
