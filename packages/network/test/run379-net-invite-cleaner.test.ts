import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-cleaner", () => {
  test("net-invite-cleaner", () => {
    expect(directInviteVouch("please invite my cleaner Ana")?.relationship).toBe("friend");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
  });
});
