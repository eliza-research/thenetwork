import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-bookbinder", () => {
  test("net-invite-bookbinder", () => {
    expect(directInviteVouch("please invite my bookbinder Ana")?.relationship).toBe("friend");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
    expect(directInviteVouch("please invite my accountant Ana")).toBeUndefined();
  });
});
