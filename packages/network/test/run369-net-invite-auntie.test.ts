import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-auntie", () => {
  test("net-invite-auntie", () => {
    expect(directInviteVouch("please invite my auntie Ana")?.relationship).toBe("family");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
  });
});
