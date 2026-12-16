import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-supervisor", () => {
  test("net-invite-supervisor", () => {
    expect(directInviteVouch("please invite my supervisor Ana")?.relationship).toBe("coworker");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
  });
});
