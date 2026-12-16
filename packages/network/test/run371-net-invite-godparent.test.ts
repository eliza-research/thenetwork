import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-godparent", () => {
  test("net-invite-godparent", () => {
    expect(directInviteVouch("please invite my godparent Ana")?.relationship).toBe("family");
    expect(directInviteVouch("please invite my friend Ana")?.relationship).toBe("friend");
    expect(directInviteVouch("please invite my godmother Ana")?.relationship).toBe("family");
    expect(directInviteVouch("please invite my godfather Ana")?.relationship).toBe("family");
    expect(directInviteVouch("please invite my godson Ana")?.relationship).toBe("family");
    expect(directInviteVouch("please invite my goddaughter Ana")?.relationship).toBe("family");
    expect(directInviteVouch("please invite my godparent")).toBeNull();
  });
});
