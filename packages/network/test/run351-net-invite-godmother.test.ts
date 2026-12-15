import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-godmother", () => {
  test("net-invite-godmother", () => {
    expect(directInviteVouch("please invite my godmother Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("please invite my godfather Ben")).toEqual({ firstName: "Ben", relationship: "family" });
  });
});
