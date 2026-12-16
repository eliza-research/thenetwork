import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-godparent", () => {
  test("net-invite-godparent", () => {
    expect(directInviteVouch("please invite my godparent Ana")?.relationship).toBe("family");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
  });
});
