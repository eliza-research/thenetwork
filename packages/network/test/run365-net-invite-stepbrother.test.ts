import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-stepbrother", () => {
  test("net-invite-stepbrother", () => {
    expect(directInviteVouch("please invite my stepbrother Ana")?.relationship).toBe("family");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
  });
});
