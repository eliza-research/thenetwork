import { describe, expect, it } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";
import { Mini } from "./mini.ts";

describe("direct invite for an age-modified cousin", () => {
  it("reads the named vouch", () => {
    expect(directInviteVouch("Invite my older cousin Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Invite my younger cousin Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Invite my elder cousin Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Invite my twin cousin Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Invite my step-cousin Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Invite my half cousin Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Send me an invite link for my older cousin Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  });

  it("keeps unnamed, third-person and withdrawn requests unread", () => {
    for (const body of ["Invite my older cousin", "Invite her older cousin Ana", "Don't invite my older cousin Ana", "Invite my older friend Ana"]) {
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
    await w.say("a", "Invite my older cousin Ana");
    await w.say("a", "2 years, well");
    await w.say("a", "CONFIRM INVITE");
    expect(requests).toEqual(["Ana"]);
  });
});
