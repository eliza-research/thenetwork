import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-trainer", () => {
  test("net-invite-trainer", () => {
    expect(directInviteVouch("please invite my trainer Ana")?.relationship).toBe("friend");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
  });
});
