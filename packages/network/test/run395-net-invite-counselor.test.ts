import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-counselor", () => {
  test("net-invite-counselor", () => {
    expect(directInviteVouch("please invite my counselor Ana")?.relationship).toBe("friend");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
    expect(directInviteVouch("please invite my accountant Ana")).toBeUndefined();
    expect(directInviteVouch("please invite my counsellor Ana")?.relationship).toBe("friend");
  });
});
