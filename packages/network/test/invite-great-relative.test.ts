import { describe, expect, it } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";
import { Mini } from "./mini.ts";

describe("direct invite for a great- relative", () => {
  it("reads the named vouch", () => {
    expect(directInviteVouch("Invite my great-grandmother Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Invite my great-grandfather Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Invite my great-grandma Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Invite my great-grandpa Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Invite my great-aunt Ana")).toEqual({ firstName: "Ana", relationship: "family" });
    expect(directInviteVouch("Invite my great uncle Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  });

  it("keeps unnamed, third-person and withdrawn requests unread", () => {
    for (const body of ["Invite my great-grandmother", "Invite her great-aunt Ana", "Don't invite my great-grandpa Ana"]) {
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
    await w.say("a", "Invite my great-aunt Ana");
    await w.say("a", "2 years, well");
    await w.say("a", "CONFIRM INVITE");
    expect(requests).toEqual(["Ana"]);
  });
});
