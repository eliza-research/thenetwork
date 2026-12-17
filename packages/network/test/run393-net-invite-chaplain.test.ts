import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-chaplain", () => {
  test("net-invite-chaplain", () => {
    expect(directInviteVouch("please invite my chaplain Ana")?.relationship).toBe("friend");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
  });
});
