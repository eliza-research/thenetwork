import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-housekeeper", () => {
  test("net-invite-housekeeper", () => {
    expect(directInviteVouch("please invite my housekeeper Ana")?.relationship).toBe("friend");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
  });
});
