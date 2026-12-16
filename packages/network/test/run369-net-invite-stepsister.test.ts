import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-stepsister", () => {
  test("net-invite-stepsister", () => {
    expect(directInviteVouch("please invite my stepsister Ana")?.relationship).toBe("family");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
  });
});
