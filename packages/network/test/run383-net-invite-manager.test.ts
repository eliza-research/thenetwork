import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-manager", () => {
  test("net-invite-manager", () => {
    expect(directInviteVouch("please invite my manager Ana")?.relationship).toBe("coworker");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
  });
});
