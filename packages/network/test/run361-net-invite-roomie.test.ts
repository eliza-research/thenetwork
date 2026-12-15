import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-roomie", () => {
  test("net-invite-roomie", () => {
    expect(directInviteVouch("please invite my roomie Ana")).toEqual({ firstName: "Ana", relationship: "roommate" });
  });
});
