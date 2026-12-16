import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-granddad", () => {
  test("net-invite-granddad", () => {
    expect(directInviteVouch("please invite my granddad Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  });
});
