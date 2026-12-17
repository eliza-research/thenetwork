import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-glazier", () => {
  test("net-invite-glazier", () => {
    expect(directInviteVouch("please invite my glazier Ana")?.relationship).toBe("friend");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
    expect(directInviteVouch("please invite my accountant Ana")).toBeUndefined();
  });
});
