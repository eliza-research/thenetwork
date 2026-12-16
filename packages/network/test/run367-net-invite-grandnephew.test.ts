import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-grandnephew", () => {
  test("net-invite-grandnephew", () => {
    expect(directInviteVouch("please invite my grandnephew Ana")?.relationship).toBe("family");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
  });
});
