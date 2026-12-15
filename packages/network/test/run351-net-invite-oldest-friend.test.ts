import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-oldest-friend", () => {
  test("net-invite-oldest-friend", () => {
    expect(directInviteVouch("please invite my oldest friend Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
    expect(directInviteVouch("please invite my old friend Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
  });
});
