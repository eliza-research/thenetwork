import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-vendor", () => {
  test("net-invite-vendor", () => {
    expect(directInviteVouch("please invite my vendor Ana")?.relationship).toBe("coworker");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
  });
});
