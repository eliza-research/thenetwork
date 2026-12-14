import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("directInviteVouch may i get an invite", () => {
  test("the may-i form reads like the can-i form", () => {
    expect(directInviteVouch("Can i get an invite for my friend Ana?")).toEqual({ firstName: "Ana", relationship: "friend" });
    expect(directInviteVouch("May i get an invite for my friend Ana?")).toEqual({ firstName: "Ana", relationship: "friend" });
    expect(directInviteVouch("May i have an invite link for my sister Ana?")).toEqual({ firstName: "Ana", relationship: "family" });
  });

  test("a refusal or a nameless relationship still opens nothing", () => {
    expect(directInviteVouch("Don't get an invite for my friend Ana")).toBeUndefined();
    expect(directInviteVouch("May i get an invite for Ana?")).toBeUndefined();
  });
});
