import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-pediatrician", () => {
  test("net-invite-pediatrician", () => {
    expect(directInviteVouch("please invite my pediatrician Ana")?.relationship).toBe("friend");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
  });
});
