import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("directInviteVouch can you send me an invite", () => {
  test("the can/could/would-you send-me form reads like the link form", () => {
    expect(directInviteVouch("Send me an invite link for my friend Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
    expect(directInviteVouch("Can you send me an invite for my friend Ana?")).toEqual({ firstName: "Ana", relationship: "friend" });
    expect(directInviteVouch("Could you please send me an invite link for my sister Ana?")).toEqual({ firstName: "Ana", relationship: "family" });
  });

  test("a refusal or a nameless relationship still opens nothing", () => {
    expect(directInviteVouch("Don't send me an invite for my friend Ana")).toBeUndefined();
    expect(directInviteVouch("Can you send me an invite for Ana?")).toBeUndefined();
  });
});
