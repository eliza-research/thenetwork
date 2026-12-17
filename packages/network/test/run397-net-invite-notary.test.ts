import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-notary", () => {
  test("net-invite-notary", () => {
    expect(directInviteVouch("please invite my notary Ana")?.relationship).toBe("coworker");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
    expect(directInviteVouch("please invite my accountant Ana")).toBeUndefined();
    expect(directInviteVouch("please invite my colleague Ana")?.relationship).toBe("coworker");
  });
});
