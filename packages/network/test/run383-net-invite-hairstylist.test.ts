import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-hairstylist", () => {
  test("net-invite-hairstylist", () => {
    expect(directInviteVouch("please invite my hairstylist Ana")?.relationship).toBe("friend");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
  });
});
