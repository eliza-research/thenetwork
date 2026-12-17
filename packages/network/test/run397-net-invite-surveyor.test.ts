import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-surveyor", () => {
  test("net-invite-surveyor", () => {
    expect(directInviteVouch("please invite my surveyor Ana")?.relationship).toBe("coworker");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
    expect(directInviteVouch("please invite my accountant Ana")).toBeUndefined();
    expect(directInviteVouch("please invite my colleague Ana")?.relationship).toBe("coworker");
  });
});
