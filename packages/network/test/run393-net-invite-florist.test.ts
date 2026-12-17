import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-florist", () => {
  test("net-invite-florist", () => {
    expect(directInviteVouch("please invite my florist Ana")?.relationship).toBe("friend");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
    expect(directInviteVouch("please invite my accountant Ana")).toBeUndefined();
  });
});
