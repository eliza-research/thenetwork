import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-surveyor", () => {
  test("net-invite-surveyor", () => {
    expect(directInviteVouch("please invite my surveyor Ana")?.relationship).toBe("friend");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
    expect(directInviteVouch("please invite my accountant Ana")).toBeUndefined();
  });
});
