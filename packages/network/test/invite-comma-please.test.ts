import { describe, expect, it } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";
import { Mini } from "./mini.ts";

describe("direct invite with a comma before please", () => {
  it('accepts a trailing ", please"', () => {
    expect(directInviteVouch("Invite my friend Alex, please")?.firstName).toBe(
      "Alex",
    );
  });

  it("keeps reported and withdrawn requests private without opening a draft", async () => {
    const privateTurns: string[] = [];
    const requests: string[] = [];
    const w = new Mini([{ id: "a", name: "Rae Kim", age: 30 }], {
      memberInviteTurnAllowed: () => true,
      onPrivateInviteTurn: (_, id) => { privateTurns.push(id); },
      issueMemberInvite: request => { requests.push(request.firstName); return { status: "review" }; },
    });
    await w.onboard("a");
    await w.say("a", "My friend said:\nInvite my friend Alex, please");
    await w.say("a", "Invite my friend Alex, please. CANCEL INVITE");
    expect(privateTurns).toHaveLength(2);
    await w.say("a", "2 years, well");
    await w.say("a", "CONFIRM INVITE");
    expect(requests).toEqual([]);
    await w.say("a", "Could you invite my friend Alex to the Network, please?");
    await w.say("a", "2 years, well");
    await w.say("a", "CONFIRM INVITE");
    expect(requests).toEqual(["Alex"]);
  });
});
