import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-goddaughter", () => {
  test("net-invite-goddaughter", () => {
    expect(directInviteVouch("please invite my goddaughter Ana")?.relationship).toBe("family");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
  });
});
