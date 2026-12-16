import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-schoolmate", () => {
  test("net-invite-schoolmate", () => {
    expect(directInviteVouch("please invite my schoolmate Ana")?.relationship).toBe("friend");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
  });
});
