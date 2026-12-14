import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("directInviteVouch send me an invite", () => {
  test("an invite asked for without the word link reads like the link form", () => {
    expect(directInviteVouch("Send me an invite link for my friend Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
    expect(directInviteVouch("Send me an invite for my friend Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
    expect(directInviteVouch("Please send me an invite for my sister Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  });

  test("a refusal or a nameless relationship still opens nothing", () => {
    expect(directInviteVouch("Don't send me an invite for my friend Ana")).toBeUndefined();
    expect(directInviteVouch("Send me an invite for Ana")).toBeUndefined();
  });
});
