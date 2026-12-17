import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-doctor", () => {
  test("net-invite-doctor", () => {
    expect(directInviteVouch("please invite my doctor Ana")?.relationship).toBe("friend");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
  });
});
