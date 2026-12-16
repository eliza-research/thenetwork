import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-landlord", () => {
  test("net-invite-landlord", () => {
    expect(directInviteVouch("please invite my landlord Ana")?.relationship).toBe("roommate");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
  });
});
