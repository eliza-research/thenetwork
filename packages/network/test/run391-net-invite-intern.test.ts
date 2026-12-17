import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-intern", () => {
  test("net-invite-intern", () => {
    expect(directInviteVouch("please invite my intern Ana")?.relationship).toBe("coworker");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
  });
});
