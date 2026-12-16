import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-pen-pal", () => {
  test("net-invite-pen-pal", () => {
    expect(directInviteVouch("please invite my pen-pal Ana")?.relationship).toBe("friend");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
  });
});
