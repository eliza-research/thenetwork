import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-boss", () => {
  test("net-invite-boss", () => {
    expect(directInviteVouch("please invite my boss Ana")?.relationship).toBe("coworker");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
  });
});
