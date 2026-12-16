import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-sibling", () => {
  test("net-invite-sibling", () => {
    expect(directInviteVouch("please invite my sibling Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  });
});
