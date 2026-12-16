import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-classmate", () => {
  test("net-invite-classmate", () => {
    expect(directInviteVouch("please invite my classmate Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
  });
});
