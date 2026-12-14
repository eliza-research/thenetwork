import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("directInviteVouch give me an invite", () => {
  test("give me reads like get me, with or without the word link", () => {
    expect(directInviteVouch("Get me an invite for my friend Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
    expect(directInviteVouch("Give me an invite for my friend Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
    expect(directInviteVouch("Please give me an invite link for my sister Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  });

  test("a refusal or a nameless relationship still opens nothing", () => {
    expect(directInviteVouch("Don't give me an invite for my friend Ana")).toBeUndefined();
    expect(directInviteVouch("Give me an invite for Ana")).toBeUndefined();
  });
});
