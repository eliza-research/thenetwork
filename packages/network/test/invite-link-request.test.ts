import { describe, expect, it } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";
import { Mini } from "./mini.ts";

// spec/memberInvitation.md, "A direct named vouch can use the adult member's allowance":
// asking for the forwarding link ("send me an invite link for my friend Ana") is a direct
// request; asking for that same link in the first person must read the same way.
describe("direct invite asked for as a link", () => {
  it("reads a first-person invite-link request like the send-me form", () => {
    expect(directInviteVouch("Send me an invite link for my friend Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
    expect(directInviteVouch("I'd like an invite link for my friend Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
    expect(directInviteVouch("I would like an invite for my sister Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("I want an invite link for my coworker Ana")).toEqual({ firstName: "Ana", relationship: "coworker" });
    expect(directInviteVouch("Can I get an invite link for my friend Ana?")).toEqual({ firstName: "Ana", relationship: "friend" });
    expect(directInviteVouch("Could I have an invite for my friend Ana?")).toEqual({ firstName: "Ana", relationship: "friend" });
    expect(directInviteVouch("Get me an invite link for my friend Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
    expect(directInviteVouch("I want an invite link for my friend Ana, please")).toEqual({ firstName: "Ana", relationship: "friend" });
  });

  it("keeps refusals, questions, and third-person asks from opening a draft", () => {
    expect(directInviteVouch("I don't want an invite for my friend Ana")).toBeUndefined();
    expect(directInviteVouch("Do I need an invite for my friend Ana?")).toBeUndefined();
    expect(directInviteVouch("She wants an invite for my friend Ana")).toBeUndefined();
    expect(directInviteVouch("I'd like an invite link for Ana")).toBeUndefined();
    expect(directInviteVouch("Can I get an invite link?")).toBeUndefined();
  });

  it("issues through the evidence and confirmation flow", async () => {
    const requests: string[] = [];
    const w = new Mini([{ id: "a", name: "Rae Kim", age: 30 }], {
      memberInviteTurnAllowed: () => true,
      issueMemberInvite: request => { requests.push(request.firstName); return { status: "review" }; },
    });
    await w.onboard("a");
    await w.say("a", "I'd like an invite link for my friend Alex");
    await w.say("a", "2 years, well");
    await w.say("a", "CONFIRM INVITE");
    expect(requests).toEqual(["Alex"]);
  });
});
