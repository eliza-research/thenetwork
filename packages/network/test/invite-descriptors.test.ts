import { expect, test } from "vitest";
import { directInviteVouch, inviteVouchEvidence } from "../src/invitation.ts";
import { Mini } from "./mini.ts";

test.each([
  "older cousin", "younger cousin", "elder cousin", "twin cousin", "step-cousin", "half cousin",
  "great-grandmother", "great-grandfather", "great-grandma", "great-grandpa", "great-aunt", "great uncle",
])("recognizes a family invite for a %s", relation => {
  expect(directInviteVouch("Invite my " + relation + " Ana")).toEqual({ firstName: "Ana", relationship: "family" });
});

test.each([
  "childhood best friend", "long-time best friend", "long time best friend", "close childhood friend",
  "work friend", "college friend", "school friend", "university friend",
])("recognizes a friend invite for a %s", relation => {
  expect(directInviteVouch("Send me an invite link for my " + relation + " Ana"))
    .toEqual({ firstName: "Ana", relationship: "friend" });
});

test.each(["older cousin", "childhood best friend", "college friend", "great-aunt"])(
  "keeps the invite private through evidence and confirmation for a %s",
  async relation => {
    expect(directInviteVouch("Invite my " + relation)).toBeUndefined();
    expect(directInviteVouch("Invite her " + relation + " Ana")).toBeUndefined();
    expect(directInviteVouch("Don't invite my " + relation + " Ana")).toBeUndefined();
    const requests: string[] = [];
    const world = new Mini([{ id: "a", name: "Rae Kim", age: 30 }], {
      memberInviteTurnAllowed: () => true,
      issueMemberInvite: request => { requests.push(request.firstName); return { status: "review" }; },
    });
    await world.onboard("a");
    await world.say("a", "Invite my " + relation + " Ana");
    await world.say("a", "2+ years, well");
    expect(requests).toEqual([]);
    await world.say("a", "CONFIRM INVITE");
    expect(requests).toEqual(["Ana"]);
  },
);

test("converts explicit lower bounds to whole months while retaining abbreviated units", () => {
  expect(inviteVouchEvidence("known her 5+ years, close")).toEqual({ durationMonths: 60, depth: "well" });
  expect(inviteVouchEvidence("known her 10+ months, close")).toEqual({ durationMonths: 10, depth: "well" });
  expect(inviteVouchEvidence("known her 2 yrs and 3+ mos, close")).toEqual({ durationMonths: 27, depth: "well" });
  expect(inviteVouchEvidence("known her several years, close")).toBeUndefined();
  expect(directInviteVouch("Invite my older friend Ana")).toBeUndefined();
});
