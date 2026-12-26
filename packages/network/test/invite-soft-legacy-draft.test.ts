import { describe, expect, it } from "vitest";
import { Mini } from "./mini.ts";

// spec/memberInvitation.md, "Confirm private relationship evidence before issuance":
// a draft is valid for fifteen minutes from the request. In soft_priority_vouch the
// service answers invite turns in one step through consumeSimpleInviteTurn and clears
// legacy pending invite state; an answer to a draft left over from off mode must take
// that same one-step path instead of resuming the confirmation wizard.
describe("soft-vouch answer to a legacy invite draft", () => {
  const world = (requests: string[]) => new Mini([{ id: "a", name: "Rae Kim", age: 30 }], {
    memberInviteTurnAllowed: () => true,
    issueMemberInvite: request => { requests.push(request.firstName); return { status: "review" }; },
  });
  const draftOf = (w: Mini) => w.net.memberList().find(m => m.id === "a")?.pendingInviteDraft;

  it("matches the relationship answer, clears the draft, and never issues on a later CONFIRM INVITE", async () => {
    const requests: string[] = [];
    const w = world(requests);
    await w.onboard("a");
    await w.say("a", "Invite my friend Shaw");
    expect(draftOf(w)?.firstName).toBe("Shaw");
    expect(w.to("a").at(-1)?.body).toContain("How long and how well");

    // The service calls this in soft_priority_vouch before the normal inbound path.
    expect(w.net.consumeSimpleInviteTurn("a", "I know them well, for two years."))
      .toEqual({ matched: true, friendName: "Shaw" });
    expect(draftOf(w)).toBeUndefined();

    await w.say("a", "CONFIRM INVITE");
    expect(requests).toEqual([]);
    expect(w.to("a").at(-1)?.body).not.toContain("Reply CONFIRM INVITE");
  });

  it("matches a non-evidence answer instead of re-asking the wizard question", async () => {
    const w = world([]);
    await w.onboard("a");
    await w.say("a", "Invite my friend Shaw");
    expect(draftOf(w)?.firstName).toBe("Shaw");

    expect(w.net.consumeSimpleInviteTurn("a", "not sure yet"))
      .toEqual({ matched: true, friendName: "Shaw" });
    expect(draftOf(w)).toBeUndefined();
  });

  it("matches a second evidence answer when the draft already holds evidence", async () => {
    const w = world([]);
    await w.onboard("a");
    await w.say("a", "Invite my friend Shaw");
    await w.say("a", "2 years, well");
    expect(draftOf(w)?.evidence).toEqual({ durationMonths: 24, depth: "well" });
    expect(w.to("a").at(-1)?.body).toContain("Reply CONFIRM INVITE");

    expect(w.net.consumeSimpleInviteTurn("a", "I know them well, for two years."))
      .toEqual({ matched: true, friendName: "Shaw" });
    expect(draftOf(w)).toBeUndefined();
  });

  it("keeps CONFIRM/CANCEL INVITE on the existing stale-turn reply, with no friend name", async () => {
    for (const body of ["CONFIRM INVITE", "CANCEL INVITE"]) {
      const w = world([]);
      await w.onboard("a");
      await w.say("a", "Invite my friend Shaw");
      expect(draftOf(w)?.firstName).toBe("Shaw");

      expect(w.net.consumeSimpleInviteTurn("a", body)).toEqual({ matched: true });
      expect(draftOf(w)).toBeUndefined();
    }
  });

  it("does not misread a reply that clearly starts a new invite as a draft answer", async () => {
    const w = world([]);
    await w.onboard("a");
    await w.say("a", "Invite my friend Shaw");
    expect(draftOf(w)?.firstName).toBe("Shaw");

    expect(w.net.consumeSimpleInviteTurn("a", "Invite my friend Maya"))
      .toEqual({ matched: true, friendName: "Maya" });
    expect(draftOf(w)).toBeUndefined();
  });

  it("does not match once the draft is fifteen minutes old, or with no draft at all", async () => {
    const w = world([]);
    await w.onboard("a");
    expect(w.net.consumeSimpleInviteTurn("a", "I know them well, for two years."))
      .toEqual({ matched: false });

    await w.say("a", "Invite my friend Shaw");
    expect(draftOf(w)?.firstName).toBe("Shaw");
    w.clock.advance(15 * 60 * 1000);
    expect(w.net.consumeSimpleInviteTurn("a", "I know them well, for two years."))
      .toEqual({ matched: false });
  });
});
