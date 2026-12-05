// spec/memberInvitation.md, "Story: Forward an invitation for someone I know": the readback tells
// the inviter to reply CONFIRM INVITE, and the confirm prompt offers CANCEL INVITE. A reply that
// ends with one final period or exclamation mark is the same direct command.
import { expect, test } from "vitest";
import { memberInvitationLink, type MemberInviteRequest } from "../src/invitation.ts";
import { Mini } from "./mini.ts";

function world() {
  const requests: MemberInviteRequest[] = [];
  const w = new Mini([{ id: "rae", name: "Rae Kim", age: 30 }], {
    memberInviteTurnAllowed: () => true,
    issueMemberInvite: request => {
      requests.push(request);
      return { status: "issued", url: memberInvitationLink({ id: "ntwrk", domain: "ntwrk.party" }, "A".repeat(43)) };
    },
  });
  return { w, requests };
}

test("a confirm that ends with a period issues the invite link", async () => {
  const { w, requests } = world();
  await w.onboard("rae");
  await w.say("rae", "Invite my friend Ana");
  await w.say("rae", "2 years, well");
  const from = w.mark();
  await w.say("rae", "CONFIRM INVITE.");
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ inviterId: "rae", firstName: "Ana", relationship: "friend", durationMonths: 24, depth: "well" });
  expect(w.to("rae", from).some(message => /You can forward this invite link/.test(message.body))).toBe(true);
});

test("a cancel that ends with a period clears the draft", async () => {
  const { w, requests } = world();
  await w.onboard("rae");
  await w.say("rae", "Invite my friend Ana");
  await w.say("rae", "2 years, well");
  const from = w.mark();
  await w.say("rae", "CANCEL INVITE.");
  expect(w.to("rae", from).some(message => message.body === "I cleared your invitation request.")).toBe(true);
  await w.say("rae", "CONFIRM INVITE");
  expect(requests).toHaveLength(0);
});

test("a spaced final mark is still the same command", async () => {
  const { w, requests } = world();
  await w.onboard("rae");
  await w.say("rae", "Invite my friend Ana");
  await w.say("rae", "2 years, well");
  const from = w.mark();
  await w.say("rae", "CONFIRM INVITE .");
  expect(requests).toHaveLength(1);
  expect(w.to("rae", from).some(message => /You can forward this invite link/.test(message.body))).toBe(true);
});

test("a spaced cancel mark clears the draft", async () => {
  const { w, requests } = world();
  await w.onboard("rae");
  await w.say("rae", "Invite my friend Ana");
  await w.say("rae", "2 years, well");
  const from = w.mark();
  await w.say("rae", "CANCEL INVITE !");
  expect(w.to("rae", from).some(message => message.body === "I cleared your invitation request.")).toBe(true);
  await w.say("rae", "CONFIRM INVITE");
  expect(requests).toHaveLength(0);
});

test("two final marks and a question stay unconfirmed", async () => {
  const { w, requests } = world();
  await w.onboard("rae");
  await w.say("rae", "Invite my friend Ana");
  await w.say("rae", "2 years, well");
  await w.say("rae", "CONFIRM INVITE..");
  await w.say("rae", "CONFIRM INVITE?");
  expect(requests).toHaveLength(0);
  await w.say("rae", "CONFIRM INVITE!");
  expect(requests).toHaveLength(1);
});
