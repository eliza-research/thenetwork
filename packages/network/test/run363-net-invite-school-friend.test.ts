import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("net-invite-school-friend", () => {
  test("net-invite-school-friend", () => {
    expect(directInviteVouch("please invite my school friend Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
  });
});
