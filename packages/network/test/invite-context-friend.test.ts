import { describe, expect, it } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";
import { Mini } from "./mini.ts";

describe("direct invite for a context friend", () => {
  it("reads the named vouch", () => {
    expect(directInviteVouch("Invite my work friend Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
    expect(directInviteVouch("Invite my college friend Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
    expect(directInviteVouch("Invite my school friend Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
    expect(directInviteVouch("Invite my university friend Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
    expect(directInviteVouch("Send me an invite link for my college friend Ana")).toEqual({ firstName: "Ana", relationship: "friend" });
  });

  it("keeps unnamed, third-person and withdrawn requests unread", () => {
    for (const body of ["Invite my work friend", "Invite her college friend Ana", "Don't invite my school friend Ana"]) {
      expect(directInviteVouch(body)).toBeUndefined();
    }
  });

  it("opens the invite draft through evidence and confirmation", async () => {
    const requests: string[] = [];
    const w = new Mini([{ id: "a", name: "Rae Kim", age: 30 }], {
      memberInviteTurnAllowed: () => true,
      issueMemberInvite: request => { requests.push(request.firstName); return { status: "review" }; },
    });
    await w.onboard("a");
    await w.say("a", "Invite my college friend Ana");
    await w.say("a", "2 years, well");
    await w.say("a", "CONFIRM INVITE");
    expect(requests).toEqual(["Ana"]);
  });
});
