import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-grandniece", () => {
  test("net-invite-grandniece", () => {
    expect(directInviteVouch("please invite my grandniece Ana")?.relationship).toBe("family");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
  });
});
