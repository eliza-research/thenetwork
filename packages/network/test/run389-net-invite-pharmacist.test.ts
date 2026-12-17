import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-pharmacist", () => {
  test("net-invite-pharmacist", () => {
    expect(directInviteVouch("please invite my pharmacist Ana")?.relationship).toBe("friend");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
  });
});
