import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("directInviteVouch will you invite", () => {
  test("the will-you form reads like the can-you form, before and after the vouch", () => {
    expect(directInviteVouch("Can you invite my friend Ana?")).toEqual({ firstName: "Ana", relationship: "friend" });
    expect(directInviteVouch("Will you invite my friend Ana?")).toEqual({ firstName: "Ana", relationship: "friend" });
    expect(directInviteVouch("My friend Ana, will you invite her?")).toEqual({ firstName: "Ana", relationship: "friend" });
  });

  test("a refusal or a nameless relationship still opens nothing", () => {
    expect(directInviteVouch("Don't invite my friend Ana")).toBeUndefined();
    expect(directInviteVouch("Will you invite Ana?")).toBeUndefined();
  });
});
