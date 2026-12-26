// Without an invite link (the service sets no NetworkContext.invite), an unmet request offers no
// invite and does not wait for a friend's name: a one-word reply afterwards is not read as one.
import { describe, expect, test } from "vitest";
import { DAY, HOUR, MINUTE } from "@thenetwork/core";
import { directInviteVouch, inviteVouchEvidence, memberInvitationLink, type MemberInviteRequest } from "../src/invitation.ts";
import { memberInviteVouchWeak } from "../../core/src/generated/memberInvitation.ts";
import { Mini } from "./mini.ts";

describe("no invite link: an unmet request does not wait for a friend's name", () => {
  test("a lone capitalized reply after requestNoneYet is not taken as a friend to invite", async () => {
    const w = new Mini([{ id: "r", name: "Rae Kim", age: 30, area: "Greenpoint", interests: ["climbing"] }], { growth: true });
    await w.onboard("r");
    await w.run(DAY);
    await w.say("r", "Anyone around who'd want to find a regular climbing partner? I'm near Greenpoint.");
    expect(await w.runUntil(() => w.to("r").some(s => /couldn't find someone/.test(s.body)), 5 * DAY)).toBe(true);
    const none = w.to("r").find(s => /couldn't find someone/.test(s.body))!;
    expect(none.body).not.toMatch(/invite/i);
    expect(w.net.memberList().find(m => m.id === "r")?.awaiting?.kind).not.toBe("growth");
    const from = w.mark();
    await w.say("r", "Bummer");
    expect(w.to("r", from).map(s => s.body).join(" ")).not.toMatch(/nothing went to|invite/i);
  });
});

test("inviteVouchEvidence reads a fraction of a unit at its stated length", () => {
  expect(inviteVouchEvidence("half of a year, know her well")).toEqual({ durationMonths: 6, depth: "well" });
  expect(inviteVouchEvidence("half of a decade, know her well")).toEqual({ durationMonths: 60, depth: "well" });
  expect(inviteVouchEvidence("a quarter of a year, know her well")).toEqual({ durationMonths: 3, depth: "well" });
  expect(inviteVouchEvidence("a quarter of a month, know her well")).toEqual({ durationMonths: 0, depth: "well" });
  expect(inviteVouchEvidence("three quarters of a year, know her well")).toEqual({ durationMonths: 9, depth: "well" });
  expect(inviteVouchEvidence("three quarters of a decade, know her well")).toEqual({ durationMonths: 90, depth: "well" });
  expect(inviteVouchEvidence("known her 2 years and half a year, close")).toEqual({ durationMonths: 30, depth: "well" });
  expect(inviteVouchEvidence("known her 2 years and a quarter of a year, close")).toEqual({ durationMonths: 27, depth: "well" });
  expect(inviteVouchEvidence("known him for 2 and a quarter years, somewhat")).toEqual({ durationMonths: 27, depth: "somewhat" });
  expect(inviteVouchEvidence("one and a quarter months, close")).toEqual({ durationMonths: 1, depth: "well" });
  expect(inviteVouchEvidence("one and three quarters of a year, close")).toEqual({ durationMonths: 21, depth: "well" });
  expect(inviteVouchEvidence("one year and three quarters, close")).toEqual({ durationMonths: 21, depth: "well" });
  expect(inviteVouchEvidence("a  quarter of a month, close")).toEqual({ durationMonths: 0, depth: "well" });
  expect(inviteVouchEvidence("three  quarters of a month, close")).toEqual({ durationMonths: 0, depth: "well" });
  expect(inviteVouchEvidence("known her a dozen years, close")).toEqual({ durationMonths: 144, depth: "well" });
  expect(inviteVouchEvidence("known her half a dozen years, close")).toEqual({ durationMonths: 72, depth: "well" });
  expect(inviteVouchEvidence("known her a dozen months, close")).toEqual({ durationMonths: 12, depth: "well" });
  expect(inviteVouchEvidence("known her half a dozen months, close")).toEqual({ durationMonths: 6, depth: "well" });
  expect(inviteVouchEvidence("known her 2 years and a dozen months, close")).toEqual({ durationMonths: 36, depth: "well" });
  expect(inviteVouchEvidence("known her half of a dozen months, close")).toEqual({ durationMonths: 6, depth: "well" });
  expect(inviteVouchEvidence("known her three quarters of a dozen months, close")).toEqual({ durationMonths: 9, depth: "well" });
  expect(inviteVouchEvidence("known her 2 years and half of a dozen months, close")).toEqual({ durationMonths: 30, depth: "well" });
  const recent = inviteVouchEvidence("known her a quarter of a dozen weeks, close");
  expect(recent).toEqual({ durationMonths: 0, depth: "well" });
  expect(memberInviteVouchWeak(recent!.durationMonths, recent!.depth)).toBe(true);
  expect(inviteVouchEvidence("known her a couple dozen years, close")).toEqual({ durationMonths: 288, depth: "well" });
  expect(inviteVouchEvidence("known her two dozen years, close")).toEqual({ durationMonths: 288, depth: "well" });
  expect(inviteVouchEvidence("known her 2 dozen months, close")).toEqual({ durationMonths: 24, depth: "well" });
  expect(inviteVouchEvidence("known her dozens of years, close")).toBeUndefined();
  expect(inviteVouchEvidence("3 weeks and three quarters of a month, close")).toEqual({ durationMonths: 1, depth: "well" });
});

test("inviteVouchEvidence reads a duration stated as under its amount below that amount", () => {
  expect(inviteVouchEvidence("less than a month, close")).toEqual({ durationMonths: 0, depth: "well" });
  expect(inviteVouchEvidence("under a month, close")).toEqual({ durationMonths: 0, depth: "well" });
  expect(inviteVouchEvidence("not even a month yet, close")).toEqual({ durationMonths: 0, depth: "well" });
  expect(inviteVouchEvidence("haven't known her a month yet, close")).toEqual({ durationMonths: 0, depth: "well" });
  expect(inviteVouchEvidence("almost a month, close")).toEqual({ durationMonths: 0, depth: "well" });
  expect(inviteVouchEvidence("less than two months, close")).toEqual({ durationMonths: 1, depth: "well" });
  expect(inviteVouchEvidence("almost a year, close")).toEqual({ durationMonths: 11, depth: "well" });
  expect(inviteVouchEvidence("a month, close")).toEqual({ durationMonths: 1, depth: "well" });
  expect(inviteVouchEvidence("more than a month, close")).toEqual({ durationMonths: 1, depth: "well" });
  expect(inviteVouchEvidence("less than 0 months, close")).toEqual({ durationMonths: 0, depth: "well" });
  expect(inviteVouchEvidence("less than zero months, close")).toEqual({ durationMonths: 0, depth: "well" });
  expect(inviteVouchEvidence("not less than a month, close")).toEqual({ durationMonths: 1, depth: "well" });
  expect(inviteVouchEvidence("no fewer than 30 days, close")).toEqual({ durationMonths: 1, depth: "well" });
  expect(inviteVouchEvidence("it isn't under a year, close")).toEqual({ durationMonths: 12, depth: "well" });
  expect(inviteVouchEvidence("less than a couple of months, close")).toEqual({ durationMonths: 1, depth: "well" });
  expect(inviteVouchEvidence("almost one and a quarter months, close")).toEqual({ durationMonths: 1, depth: "well" });
  expect(inviteVouchEvidence("less than 3 weeks and 9 days, close")).toEqual({ durationMonths: 0, depth: "well" });
});

test("a withheld join receipt rides the next real reply once, after restart and a fresh consent check", async () => {
  const w = new Mini([{ id: "r", name: "Rae Kim", age: 30, area: "Greenpoint" }], { growth: true });
  w.net.init({ ...w.ctx(), invite: (_inviter, first) => first.toLowerCase() });
  await w.onboard("r");
  await w.say("r", "My friend Maya would love this, can you invite them?");
  await w.say("r", "My friend Theo would love this, can you invite them?");
  await w.say("r", "My friend Priya would love this, can you invite them?");
  await w.run(3 * DAY);
  for (const [id, name] of [["maya", "Maya Lee"], ["theo", "Theo Jones"], ["priya", "Priya Hall"]] as const) {
    w.add({ id, name, age: 30 });
    w.members.find(member => member.id === id)!.invitedBy = "r";
    await w.say(id, "Hi, I'm joining!");
  }
  expect(w.logs.filter(log => log.kind === "send_refused" && log.detail.kind === "invite_notice"
    && log.detail.reason === "conversation_streak")).toHaveLength(2);
  const beforeReply = w.mark();
  expect(w.to("r").filter(message => /just joined/.test(message.body))).toEqual([
    expect.objectContaining({ body: expect.stringContaining("Maya just joined."), meta: expect.objectContaining({ invitationJoins: ["maya"] }) }),
  ]);

  w.restart();
  await w.net.onInbound({ id: "stop-priya", memberId: "priya", body: "STOP", channel: "sms", ts: w.clock.now(), keyword: "STOP" });
  await w.say("r", "Anything fun near Williamsburg this weekend?");
  const receipts = () => w.to("r", beforeReply).filter(message => /just joined/.test(message.body));
  expect(receipts()).toHaveLength(1);
  expect(receipts()[0]).toMatchObject({ reply: true, meta: { invitationJoins: ["theo"] } });
  expect(receipts()[0]!.body).toContain("Theo just joined.");
  expect(receipts()[0]!.body).not.toMatch(/Maya|Priya/);
  await w.say("r", "Anything fun near Williamsburg tonight?");
  expect(receipts()).toHaveLength(1);
});

// spec/outreachPolicy.md, "An eligible join receipt can ride on a current reply": the receipt
// stays pending until it goes out or goes stale, so a paused inviter still hears on a reply.
test("a join receipt survives the inviter's paused account and rides a reply", async () => {
  const w = new Mini([{ id: "r", name: "Rae Kim", age: 30, area: "Greenpoint" }], { growth: true });
  w.net.init({ ...w.ctx(), invite: (_inviter, first) => first.toLowerCase() });
  await w.onboard("r");
  w.add({ id: "maya", name: "Maya Lee", age: 30 });
  w.members.find(member => member.id === "maya")!.invitedBy = "r";
  const rae = w.members.find(member => member.id === "r")!;
  const quiet = rae.prefs!.quietHours;
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", hour: "2-digit" }).format(w.clock.now()));
  rae.prefs!.quietHours = [hour, (hour + 22) % 24];
  expect(w.net.welcomeJoined("maya", "r")).toBe(true);
  rae.prefs!.quietHours = quiet;
  expect(w.net.memberList().find(m => m.id === "r")?.pendingInviteJoins?.map(n => n.inviteeId)).toEqual(["maya"]);
  const from = w.mark();
  Object.assign(rae, { accountStatus: "paused" });
  await w.say("r", "Anything fun near Williamsburg this weekend?");
  expect(w.to("r", from).filter(message => /Maya just joined/.test(message.body))).toEqual([
    expect.objectContaining({ reply: true, body: expect.stringContaining("Maya just joined.") }),
  ]);
  await w.say("r", "Anything fun near Williamsburg tonight?");
  expect(w.to("r", from).filter(message => /Maya just joined/.test(message.body))).toHaveLength(1);
});

// spec/outreachPolicy.md, "An eligible join receipt can ride on a current reply".
test("a join receipt queued while the inviter is opted out still rides a reply after START", async () => {
  const w = new Mini([{ id: "r", name: "Rae Kim", age: 30, area: "Greenpoint" }], { growth: true });
  w.net.init({ ...w.ctx(), invite: (_inviter, first) => first.toLowerCase() });
  await w.onboard("r");
  await w.net.onInbound({ id: "stop-r", memberId: "r", body: "STOP", channel: "sms", ts: w.clock.now(), keyword: "STOP" });
  w.add({ id: "maya", name: "Maya Lee", age: 30 });
  w.members.find(member => member.id === "maya")!.invitedBy = "r";
  expect(w.net.welcomeJoined("maya", "r")).toBe(true);
  expect(w.to("r").filter(message => /Maya just joined/.test(message.body))).toEqual([]);
  await w.net.onInbound({ id: "start-r", memberId: "r", body: "START", channel: "sms", ts: w.clock.now(), keyword: "START" });
  await w.say("r", "Anything fun near Williamsburg this weekend?");
  expect(w.to("r").filter(message => /Maya just joined/.test(message.body))).toHaveLength(1);
  await w.say("r", "Anything fun near Williamsburg tonight?");
  expect(w.to("r").filter(message => /Maya just joined/.test(message.body))).toHaveLength(1);
});

// spec/outreachPolicy.md, "An eligible join receipt can ride on a current reply".
test("a verified cross-city join receipt queued while the inviter is opted out still rides a reply after START", async () => {
  const w = new Mini([{ id: "rae", name: "Rae Kim", age: 30 }]);
  w.net.init({ ...w.ctx(), verifiedJoinedInviteeName: (inviter, invitee) => inviter === "rae" && invitee === "foreign" ? "Orla" : undefined });
  await w.onboard("rae");
  await w.net.onInbound({ id: "stop-rae", memberId: "rae", body: "STOP", channel: "sms", ts: w.clock.now(), keyword: "STOP" });
  w.net.announceVerifiedInviteJoin("rae", "foreign", w.clock.now());
  expect(w.to("rae").filter(message => /Orla just joined/.test(message.body))).toEqual([]);
  await w.net.onInbound({ id: "start-rae", memberId: "rae", body: "START", channel: "sms", ts: w.clock.now(), keyword: "START" });
  await w.say("rae", "Anything fun near Williamsburg this weekend?");
  expect(w.to("rae").filter(message => /Orla just joined/.test(message.body))).toHaveLength(1);
  await w.say("rae", "Anything fun near Williamsburg tonight?");
  expect(w.to("rae").filter(message => /Orla just joined/.test(message.body))).toHaveLength(1);
});

// spec/outreachPolicy.md, "An eligible join receipt can ride on a current reply".
test("a late-attributed join receipt queued while the invitee is opted out still rides a reply after the invitee starts again", async () => {
  const w = new Mini([{ id: "r", name: "Rae Kim", age: 30, area: "Greenpoint" }], { growth: true });
  w.net.init({ ...w.ctx(), invite: (_inviter, first) => first.toLowerCase() });
  await w.onboard("r");
  w.add({ id: "maya", name: "Maya Lee", age: 30 });
  await w.say("maya", "Hi, I'm joining!");
  w.members.find(member => member.id === "maya")!.invitedBy = "r";
  await w.net.onInbound({ id: "stop-maya", memberId: "maya", body: "STOP", channel: "sms", ts: w.clock.now(), keyword: "STOP" });
  expect(w.net.welcomeJoined("maya", "r")).toBe(false);
  expect(w.net.memberList().find(m => m.id === "r")?.pendingInviteJoins?.map(n => n.inviteeId)).toEqual(["maya"]);
  await w.net.onInbound({ id: "start-maya", memberId: "maya", body: "START", channel: "sms", ts: w.clock.now(), keyword: "START" });
  await w.say("r", "Anything fun near Williamsburg this weekend?");
  expect(w.to("r").filter(message => /Maya just joined/.test(message.body))).toHaveLength(1);
  await w.say("r", "Anything fun near Williamsburg tonight?");
  expect(w.to("r").filter(message => /Maya just joined/.test(message.body))).toHaveLength(1);
});

// spec/memberInvitation.md, "Story: Forward an invitation for someone I know".
test("only a direct adult vouch gets an app-owned link and a new verified acceptance can tell its inviter", async () => {
  const token = "A".repeat(43);
  const link = memberInvitationLink({ id: "ntwrk", domain: "ntwrk.party" }, token);
  const requests: MemberInviteRequest[] = [];
  const w = new Mini([
    { id: "rae", name: "Rae Kim", age: 30 },
    { id: "minor", name: "Pia Lee", age: 17 },
  ], {
    memberInviteTurnAllowed: (_id, messageId) => messageId !== "unsigned",
    issueMemberInvite: request => {
      requests.push(request);
      return { status: "issued", url: request.firstName === "Eli" ? link : "https://example.org/join" };
    },
  });
  const ctx = w.ctx();
  const noticeKeys: string[] = [];
  w.net.init({ ...ctx, send: (id, body, opts) => {
    if (opts?.meta?.invitationJoins) noticeKeys.push(opts.idempotencyKey ?? "");
    return ctx.send(id, body, opts);
  } });
  await w.onboard("rae", "minor");
  await w.say("rae", "Don't invite my friend Eli.");
  await w.say("rae", "My friend Eli would love this.");
  await w.say("minor", "Invite my friend Eli");
  await w.net.onInbound({ id: "profile", memberId: "rae", body: "Invite my friend Eli", channel: "sms", ts: w.clock.now(), source: "mcp" });
  await w.net.onInbound({ id: "unsigned", memberId: "rae", body: "Invite my friend Eli", channel: "sms", ts: w.clock.now() });
  expect(requests).toHaveLength(0);

  const start = w.mark();
  await w.say("rae", "Invite my friend Zoe");
  await w.say("rae", "2 years, well");
  await w.say("rae", "CONFIRM INVITE");
  expect(w.sent.slice(start).some(message => /https:\/\//.test(message.body))).toBe(false);
  expect(w.net.counters.invitesSent).toBe(0);
  await w.say("rae", "I'd like to invite my cousin Eli.");
  await w.say("rae", "CONFIRM INVITE");
  expect(requests).toHaveLength(1);
  await w.say("rae", "two years, well");
  await w.say("rae", "yes");
  expect(requests).toHaveLength(1);
  await w.say("rae", "CONFIRM INVITE");
  expect(requests.at(-1)).toMatchObject({ inviterId: "rae", firstName: "Eli", relationship: "family", durationMonths: 24, depth: "well", disposition: "issue", reviewReasons: [] });
  expect(requests.at(-1)!.requestId).not.toBe(requests.at(-1)!.messageId);
  expect(w.sent.slice(start).filter(message => message.body.includes(link))).toEqual([
    expect.objectContaining({ to: "rae", reply: true, meta: expect.objectContaining({ approvedInviteLink: link }) }),
  ]);
  expect(JSON.stringify(w.net.exportState())).not.toContain(token);

  w.add({ id: "eli", name: "Eli Reed", age: 28 });
  w.members.find(member => member.id === "eli")!.invitedBy = "rae";
  expect(w.net.welcomeJoined("eli", "rae")).toBe(true);
  expect(w.net.welcomeJoined("eli", "rae")).toBe(false);
  expect(w.to("rae").filter(message => message.body.includes("Eli just joined."))).toHaveLength(1);
  expect(noticeKeys).toEqual([expect.stringMatching(/^invite-notice:rae:/)]);
});

// spec/memberInvitation.md, "Story: Forward an invitation for someone I know": a kinship word names the family relationship.
test("a direct vouch naming a sister starts the invite draft as family", async () => {
  const requests: MemberInviteRequest[] = [];
  const w = new Mini([{ id: "rae", name: "Rae Kim", age: 30 }], {
    memberInviteTurnAllowed: () => true,
    issueMemberInvite: request => {
      requests.push(request);
      return { status: "issued", url: memberInvitationLink({ id: "ntwrk", domain: "ntwrk.party" }, "A".repeat(43)) };
    },
  });
  await w.onboard("rae");
  await w.say("rae", "Don't invite my sister Ana.");
  await w.say("rae", "My sister Ana would love this.");
  expect(w.to("rae").some(message => /How long and how well have you known Ana/.test(message.body))).toBe(false);
  await w.say("rae", "Invite my sister Ana");
  expect(w.to("rae").some(message => /How long and how well have you known Ana/.test(message.body))).toBe(true);
  await w.say("rae", "5 years, well");
  await w.say("rae", "CONFIRM INVITE");
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ inviterId: "rae", firstName: "Ana", relationship: "family", durationMonths: 60, depth: "well", disposition: "issue" });
});

test("confirmed weak, unusual or clustered vouches wait for review without storing the invitation conversation", async () => {
  const attempts: MemberInviteRequest[] = [], privateTurns: string[] = [];
  const reviewId = `mir_${"a".repeat(32)}`;
  const w = new Mini([{ id: "rae", name: "Rae Kim", age: 30 }], {
    memberInviteTurnAllowed: () => true,
    onPrivateInviteTurn: (_id, messageId) => { privateTurns.push(messageId); },
    issueMemberInvite: request => {
      attempts.push(request);
      return request.disposition === "review" ? { status: "review", reviewId }
        : { status: "issued", url: memberInvitationLink({ id: "ntwrk", domain: "ntwrk.party" }, "A".repeat(43)) };
    },
  });
  await w.onboard("rae");
  await w.say("rae", "Invite my friend Colin");
  await w.say("rae", "2 years, well");
  await w.run(15 * MINUTE);
  await w.say("rae", "CONFIRM INVITE");
  expect(attempts).toHaveLength(0);

  for (const [name, evidence] of [["Luz", "2 years, well"], ["Inez", "3 weeks, met once. We met online."], ["Sol", "1 year, well"]]) {
    await w.say("rae", `Invite my friend ${name}`);
    await w.say("rae", evidence!);
    await w.say("rae", "CONFIRM INVITE");
  }
  expect(attempts.map(({ disposition, reviewReasons }) => ({ disposition, reviewReasons }))).toEqual([
    { disposition: "issue", reviewReasons: [] },
    { disposition: "review", reviewReasons: ["weak_vouch", "risk_language"] },
    { disposition: "review", reviewReasons: ["burst"] },
  ]);
  expect(w.sent.filter(message => message.body.includes(reviewId))).toHaveLength(2);
  expect(privateTurns).toHaveLength(12);
  expect(JSON.stringify(w.net.exportState())).not.toMatch(/met online|Inez|Sol|mir_/);
});

test("a verified cross-city notice leaves the invitee out of this Network and redacts the saved reply", async () => {
  const w = new Mini([{ id: "rae", name: "Rae Kim", age: 30 }]);
  w.net.init({ ...w.ctx(), verifiedJoinedInviteeName: (inviter, invitee) => inviter === "rae" && invitee === "foreign" ? "Orla" : undefined });
  await w.onboard("rae");
  w.net.announceVerifiedInviteJoin("rae", "foreign", w.clock.now());
  w.net.announceVerifiedInviteJoin("rae", "foreign", w.clock.now());
  const notices = w.to("rae").filter(message => message.meta.invitationJoins);
  expect(notices).toEqual([expect.objectContaining({ body: expect.stringContaining("Orla just joined."), meta: expect.objectContaining({ invitationJoins: ["foreign"] }) })]);
  expect(w.net.memberList().some(member => member.id === "foreign")).toBe(false);
  expect(JSON.stringify(w.net.exportState())).not.toContain("Orla");
});

test("single-meeting vouches with intervening or past-time detail hold for weak_vouch review while recurring schedules and negated closeness classify accurately", async () => {
  const attempts: MemberInviteRequest[] = [];
  const reviewId = `mir_${"b".repeat(32)}`;
  const w = new Mini([{ id: "rae", name: "Rae Kim", age: 30 }], {
    memberInviteTurnAllowed: () => true,
    issueMemberInvite: request => {
      attempts.push(request);
      return request.disposition === "review" ? { status: "review", reviewId }
        : { status: "issued", url: memberInvitationLink({ id: "ntwrk", domain: "ntwrk.party" }, "B".repeat(43)) };
    },
  });
  await w.onboard("rae");
  for (const [name, evidence] of [
    ["Maya", "2 months, met at a party once and got along well"],
    ["Liam", "6 months, met him once a while back, we got along well"],
    ["Cleo", "6 months, met her once a few months ago at a party, got along well"],
    ["Owen", "1 year, met him once a year ago at a wedding, know him well enough"],
    ["Zara", "6 months, met once a couple of months ago, seemed close to my friends"],
    ["Kai", "2 years, met him once a year or so ago, know him well"],
    ["Jude", "2 years, met her once a month back at a gig, got along well"],
    ["Milo", "2 years, met him once a year back in 2023, know him well"],
    ["Vera", "2 years, met her once a month earlier, know her well"],
    ["Theo", "6 months, I don't know him well yet"],
    ["Lina", "2 years, we don't know each other well"],
    ["Nia", "2 years, close friends who met once a week"],
  ]) {
    await w.say("rae", `Invite my friend ${name}`);
    await w.say("rae", evidence!);
    await w.say("rae", "CONFIRM INVITE");
    await w.run(31 * DAY);
  }
  expect(attempts.map(({ firstName, durationMonths, depth, disposition, reviewReasons }) => ({
    firstName, durationMonths, depth, disposition, reviewReasons,
  }))).toEqual([
    { firstName: "Maya", durationMonths: 2, depth: "met_once", disposition: "review", reviewReasons: ["weak_vouch"] },
    { firstName: "Liam", durationMonths: 6, depth: "met_once", disposition: "review", reviewReasons: ["weak_vouch"] },
    { firstName: "Cleo", durationMonths: 6, depth: "met_once", disposition: "review", reviewReasons: ["weak_vouch"] },
    { firstName: "Owen", durationMonths: 12, depth: "met_once", disposition: "review", reviewReasons: ["weak_vouch"] },
    { firstName: "Zara", durationMonths: 6, depth: "met_once", disposition: "review", reviewReasons: ["weak_vouch"] },
    { firstName: "Kai", durationMonths: 24, depth: "met_once", disposition: "review", reviewReasons: ["weak_vouch"] },
    { firstName: "Jude", durationMonths: 24, depth: "met_once", disposition: "review", reviewReasons: ["weak_vouch"] },
    { firstName: "Milo", durationMonths: 24, depth: "met_once", disposition: "review", reviewReasons: ["weak_vouch"] },
    { firstName: "Vera", durationMonths: 24, depth: "met_once", disposition: "review", reviewReasons: ["weak_vouch"] },
    { firstName: "Theo", durationMonths: 6, depth: "somewhat", disposition: "issue", reviewReasons: [] },
    { firstName: "Lina", durationMonths: 24, depth: "somewhat", disposition: "issue", reviewReasons: [] },
    { firstName: "Nia", durationMonths: 24, depth: "well", disposition: "issue", reviewReasons: [] },
  ]);
  await w.say("rae", "Invite my friend Omar");
  await w.say("rae", "Well, I've known him for 6 months");
  await w.say("rae", "CONFIRM INVITE");
  expect(attempts.some(a => a.firstName === "Omar")).toBe(false);
  expect(inviteVouchEvidence("half a year, know her well")).toEqual({ durationMonths: 6, depth: "well" });
  expect(inviteVouchEvidence("a year and a half, know her well")).toEqual({ durationMonths: 18, depth: "well" });
  expect(inviteVouchEvidence("one and a half years, know her well")).toEqual({ durationMonths: 18, depth: "well" });
  expect(inviteVouchEvidence("two and a half years, close friends")).toEqual({ durationMonths: 30, depth: "well" });
  expect(inviteVouchEvidence("8 months, not met once, we work together well")).toEqual({ durationMonths: 8, depth: "well" });
  expect(inviteVouchEvidence("8 months, not just met once, we're close")).toEqual({ durationMonths: 8, depth: "well" });
  expect(inviteVouchEvidence("8 months, not only met once, we're close")).toEqual({ durationMonths: 8, depth: "well" });
  expect(inviteVouchEvidence("1 year, met more than once, very close")).toEqual({ durationMonths: 12, depth: "well" });
  expect(inviteVouchEvidence("1 year, spoken once per week, know her well")).toEqual({ durationMonths: 12, depth: "well" });
  expect(inviteVouchEvidence("1 year, hung out once every month, close friends")).toEqual({ durationMonths: 12, depth: "well" });
  expect(inviteVouchEvidence("2 years, hung out once every two weeks, close friends")).toEqual({ durationMonths: 24, depth: "well" });
  expect(inviteVouchEvidence("3 years, met once a year at our reunion, close friends")).toEqual({ durationMonths: 36, depth: "well" });
  expect(inviteVouchEvidence("3 years, met once a week back in college, close friends")).toEqual({ durationMonths: 36, depth: "met_once" });
  expect(inviteVouchEvidence("2 years, met him once a year back in 2023, know him well")).toEqual({ durationMonths: 24, depth: "met_once" });
  expect(inviteVouchEvidence("2 years, met her once a month earlier, know her well")).toEqual({ durationMonths: 24, depth: "met_once" });
  expect(inviteVouchEvidence("2 years, met her once a month before, know her well")).toEqual({ durationMonths: 24, depth: "met_once" });
  expect(inviteVouchEvidence("2 years, met him once a week prior, know him well")).toEqual({ durationMonths: 24, depth: "met_once" });
  expect(inviteVouchEvidence("2 years, met him once a month previously, know him well")).toEqual({ durationMonths: 24, depth: "met_once" });
  expect(inviteVouchEvidence("2 years, met at one time or another, close friends")).toEqual({ durationMonths: 24, depth: "well" });
  expect(inviteVouchEvidence("6 months, hung out once or twice, know him well")).toEqual({ durationMonths: 6, depth: "well" });
  expect(inviteVouchEvidence("3 months, only talked to her at work, know her well")).toEqual({ durationMonths: 3, depth: "well" });
  expect(inviteVouchEvidence("2 years, met him once a month or two ago, we got along well")).toEqual({ durationMonths: 24, depth: "met_once" });
  expect(inviteVouchEvidence("2 years, met her once a year and a half ago, close with my sister")).toEqual({ durationMonths: 24, depth: "met_once" });
  expect(inviteVouchEvidence("2 years, met him once a year back, get along well")).toEqual({ durationMonths: 24, depth: "met_once" });
  expect(inviteVouchEvidence("2 years, met him a single time at a meetup, seemed well spoken")).toEqual({ durationMonths: 24, depth: "met_once" });
  expect(inviteVouchEvidence("2 years, met her one time last spring, got along well")).toEqual({ durationMonths: 24, depth: "met_once" });
  expect(inviteVouchEvidence("4 months, not close friends yet")).toEqual({ durationMonths: 4, depth: "somewhat" });
  expect(inviteVouchEvidence("4 months, not that close yet")).toEqual({ durationMonths: 4, depth: "somewhat" });
  expect(inviteVouchEvidence("5 months, we aren't that close")).toEqual({ durationMonths: 5, depth: "somewhat" });
  expect(inviteVouchEvidence("5 months, wouldn't say we're close")).toEqual({ durationMonths: 5, depth: "somewhat" });
  expect(inviteVouchEvidence("5 months, wouldn't say we're that close")).toEqual({ durationMonths: 5, depth: "somewhat" });
  expect(inviteVouchEvidence("6 months, acquaintances from climbing, get along well")).toEqual({ durationMonths: 6, depth: "somewhat" });
  expect(inviteVouchEvidence("6 months, know her casually, get along well")).toEqual({ durationMonths: 6, depth: "somewhat" });
  expect(inviteVouchEvidence("2 years, we don't know each other well")).toEqual({ durationMonths: 24, depth: "somewhat" });
  expect(inviteVouchEvidence("2 years, we do not know one another very well")).toEqual({ durationMonths: 24, depth: "somewhat" });
  expect(inviteVouchEvidence("1 year, wouldn't say I know him well")).toEqual({ durationMonths: 12, depth: "somewhat" });
  expect(inviteVouchEvidence("Well, I've known him for 6 months")).toBeUndefined();
  expect(inviteVouchEvidence("1 year, well we just started hanging out")).toBeUndefined();
  expect(inviteVouchEvidence("Well, we've known each other for 2 years and know him well")).toEqual({ durationMonths: 24, depth: "well" });
});

test("inviteVouchEvidence reads best friends as a strong depth, negated as somewhat", () => {
  expect(inviteVouchEvidence("5 years, we're best friends")).toEqual({ durationMonths: 60, depth: "well" });
  expect(inviteVouchEvidence("known her 5 years, she's my best friend")).toEqual({ durationMonths: 60, depth: "well" });
  expect(inviteVouchEvidence("5 years, they're my best friend")).toEqual({ durationMonths: 60, depth: "well" });
  expect(inviteVouchEvidence("5 years, they're my best friends")).toEqual({ durationMonths: 60, depth: "well" });
  expect(inviteVouchEvidence("5 years, they are my best friends")).toEqual({ durationMonths: 60, depth: "well" });
  expect(inviteVouchEvidence("4 months, not best friends yet")).toEqual({ durationMonths: 4, depth: "somewhat" });
  expect(inviteVouchEvidence("5 months, we aren't best friends")).toEqual({ durationMonths: 5, depth: "somewhat" });
  expect(inviteVouchEvidence("5 months, wouldn't say we're best friends")).toEqual({ durationMonths: 5, depth: "somewhat" });
  expect(inviteVouchEvidence("5 months, he isn't my best friend")).toEqual({ durationMonths: 5, depth: "somewhat" });
  expect(inviteVouchEvidence("5 months, she's not my best friend")).toEqual({ durationMonths: 5, depth: "somewhat" });
  expect(inviteVouchEvidence("5 months, we've never been best friends")).toEqual({ durationMonths: 5, depth: "somewhat" });
  expect(inviteVouchEvidence("5 months, wouldn't say she's my best friend")).toEqual({ durationMonths: 5, depth: "somewhat" });
  expect(inviteVouchEvidence("5 years, she is not my best friend")).toEqual({ durationMonths: 60, depth: "somewhat" });
  expect(inviteVouchEvidence("5 years, she isn't my best friend")).toEqual({ durationMonths: 60, depth: "somewhat" });
  expect(inviteVouchEvidence("5 months, she is not her best friend")).toEqual({ durationMonths: 5, depth: "somewhat" });
  expect(inviteVouchEvidence("5 months, he isn't his best friend")).toEqual({ durationMonths: 5, depth: "somewhat" });
  expect(inviteVouchEvidence("5 months, they are not their best friends")).toEqual({ durationMonths: 5, depth: "somewhat" });
  expect(inviteVouchEvidence("5 months, wouldn't say he's her best friend")).toEqual({ durationMonths: 5, depth: "somewhat" });
  expect(inviteVouchEvidence("5 months, they're not my best friends")).toEqual({ durationMonths: 5, depth: "somewhat" });
  expect(inviteVouchEvidence("5 months, they aren't my best friends")).toEqual({ durationMonths: 5, depth: "somewhat" });
  expect(inviteVouchEvidence("5 months, wouldn't say they're my best friends")).toEqual({ durationMonths: 5, depth: "somewhat" });
  expect(inviteVouchEvidence("we’ve been best friends for 5 months")).toEqual({ durationMonths: 5, depth: "well" });
  expect(inviteVouchEvidence("5 months, my best friend's sister")).toBeUndefined();
  expect(inviteVouchEvidence("5 months, she’s his best friend")).toBeUndefined();
  expect(inviteVouchEvidence("5 months, they're his best friends")).toBeUndefined();
  expect(inviteVouchEvidence("5 months, they're my best friends' sister")).toBeUndefined();
  expect(inviteVouchEvidence("5 months, met once, my best friend’s sister")).toEqual({ durationMonths: 5, depth: "met_once" });
});

test("inviteVouchEvidence reads negated and duration phrasing as no strong depth", () => {
  // Consolidated guard table: negated close/well/best-friends forms read as
  // somewhat, duration phrasing that borrows a depth word ("well over",
  // "as well", "close to 2 years", "a little over") states no depth, and
  // the positive forms beside them still read as well/somewhat/met_once.
  const somewhat = (durationMonths: number) => ({ durationMonths, depth: "somewhat" as const });
  const well = (durationMonths: number) => ({ durationMonths, depth: "well" as const });
  const metOnce = (durationMonths: number) => ({ durationMonths, depth: "met_once" as const });
  const S = somewhat, W = well, M = metOnce;
  const cases = [
// 7631,7600 call
["5 months, wouldn't call us best friends",S(5)],["5 months, wouldn't call her my best friend",S(5)],["5 months, I call us best friends",W(5)],
["5 months, wouldn't call us close",S(5)],["5 months, wouldn't call her a close friend",S(5)],["5 months, I call us close",W(5)],
// 7304,7248 think
["5 months, I don't think we're best friends",S(5)],["5 months, I do not think that she's my best friend",S(5)],["5 months, I don't think we are besties",S(5)],
["5 months, I don't think we're close",S(5)],["5 months, I don't think we are that close",S(5)],["5 months, I do not think that we're very close",S(5)],
// 6919,6872
["known her 2 years, I wouldn't say we're really close",S(24)],["known her 2 years, I wouldn't say we're very close",S(24)],["known her 2 years, I wouldn't say really close",S(24)],["known her 2 years, I would say we're really close",W(24)],
["known her 2 years, we aren't particularly close",S(24)],["known her 2 years, we aren't especially close",S(24)],["known her 2 years, she isn't particularly close",S(24)],["known her 2 years, we are particularly close",W(24)],
// 6376,6341
["known her 2 years, I don't know her that well",S(24)],["known her 2 years, I don't know them that well",S(24)],["known her 2 years, my close friend",W(24)],
["known her 2 years, not my close friend",S(24)],["known her 2 years, she isn't my close friend",S(24)],
// 6045,6032 can't
["5 months, I can't say we're best friends",S(5)],["5 months, I cannot say we are best friends",S(5)],["5 months, I can't really say she's my best friend",S(5)],
["5 months, I can't say we're close",S(5)],["5 months, I cannot say we are very close",S(5)],["5 months, I can't really say we're that close",S(5)],
// 5641,5419
["5 months, we've never been close",S(5)],["5 months, we have never been very close",S(5)],["5 months, we haven't been close",S(5)],
["4 months, we're no longer close",S(4)],["4 months, not at all close",S(4)],["5 months, we aren't well",S(5)],
// 5260
["We are not acquaintances. I know her well and have known her for two years.",W(24)],
["We are acquaintances. I have known her for two years.",S(24)],
["I know her well and have known her for two years, but we have never met once.",W(24)],
["I have known her for two years and we met once.",M(24)],
// duration family
["I know her well and have known her somewhat over two years.",W(24)],
["known her well, going on 2 years",W(23)],["going on two years, known her somewhat",S(23)],["what's going on, known her well for 2 years",W(24)],
["known her close to 2 years",undefined],["known her close to two years",undefined],["known her well, close to 2 years",W(23)],["we are close, known her close to 2 years",W(23)],["close to her for 2 years",W(24)],
["I've known her well over two years",undefined],["well over two years, I know her somewhat",S(24)],["I know her well, over two years",W(24)],
["a little over 2 years",undefined],["known her a little bit over 2 years, well",W(24)],["known her a little more than 2 years, well",W(24)],["known her a little under 2 years, well",W(23)],["known her a little less than 2 years, well",W(23)],
["know her a little, 2 years",S(24)],["know her a little bit, 2 years",S(24)],
["known her 2 years as well",undefined],["known her 2 years, she is well-known",undefined],["known her 2 years, well, as well",W(24)],["known her 2 years, somewhat, she is well-known",S(24)],
// positive controls / existing live behaviour spot checks
["5 years, we're best friends",W(60)],["5 months, wouldn't say we're best friends",S(5)],["4 months, not close friends yet",S(4)],
["6 months, acquaintances from climbing, get along well",S(6)],["2 years, we don't know each other well",S(24)],
["8 months, not met once, we work together well",W(8)],["8 months, not just met once, we're close",W(8)],
["Well, I've known him for 6 months",undefined],["known her 2 years, we are close",W(24)],["known her 2 years, I know her well",W(24)],
["known her 2 years, somewhat",S(24)],["2 years, met once a week back in college, close friends",M(24)],
// review: even / a close friend / spaced well known / never even met once
["known her 2 years, not even close",S(24)],["known her 2 years, she is not a close friend",S(24)],["known her 2 years, she is well known",undefined],["known her 2 years, we have never even met once",undefined],
["known her 2 years, not even a close friend",S(24)],["known her 2 years, she isn't even close",S(24)],["known her 2 years, she isn't a close friend",S(24)],["known her 2 years, she is a close friend",W(24)],
["known her 2 years, well known, I know her well",W(24)],["known her 2 years, we haven't even met once, we work together well",W(24)],["known her 2 years, not even best friends",S(24)],
// review: wasn't / hardly/barely/didn't/never know forms, with positive controls
["known her 2 years, she wasn't close",S(24)],["known her 2 years, he wasn't my close friend",S(24)],["known her 2 years, she wasn't a close friend",S(24)],["known her 2 years, he wasn't well",S(24)],
["known her 2 years, I hardly know her well",S(24)],["known her 2 years, I barely know her well",S(24)],["known her 2 years, I didn't know her well",S(24)],["known her 2 years, I never knew her well",S(24)],
["known her 2 years, she was close",W(24)],["known her 2 years, she was my close friend",W(24)],["known her 2 years, I did know her well",W(24)],["known her 2 years, I knew her well",W(24)],
  ] as const;
  for (const [input, expected] of cases) {
    if (expected === undefined) expect(inviteVouchEvidence(input)).toBeUndefined();
    else expect(inviteVouchEvidence(input)).toEqual(expected);
  }
});

test("inviteVouchEvidence adds a second duration after and", () => {
  expect(inviteVouchEvidence("a year and 6 months, know her well")).toEqual({ durationMonths: 18, depth: "well" });
  expect(inviteVouchEvidence("a year and three months, know her well")).toEqual({ durationMonths: 15, depth: "well" });
  expect(inviteVouchEvidence("2 years and 3 months, close friends")).toEqual({ durationMonths: 27, depth: "well" });
  expect(inviteVouchEvidence("a year and a quarter, know her well")).toEqual({ durationMonths: 15, depth: "well" });
  expect(inviteVouchEvidence("a year and a quarter year, know her well")).toEqual({ durationMonths: 15, depth: "well" });
  expect(inviteVouchEvidence("a year and a couple of months, know her well")).toEqual({ durationMonths: 14, depth: "well" });
  expect(inviteVouchEvidence("a couple of years, know her well")).toEqual({ durationMonths: 24, depth: "well" });
  expect(inviteVouchEvidence("2 years and 3 kids, close friends")).toEqual({ durationMonths: 24, depth: "well" });
});

test("inviteVouchEvidence reads spelled amounts past twelve at their stated length", () => {
  expect(inviteVouchEvidence("fifteen years, know her well")).toEqual({ durationMonths: 180, depth: "well" });
  expect(inviteVouchEvidence("twenty years, close friends")).toEqual({ durationMonths: 240, depth: "well" });
  // A compound reads whole, never as its unit alone.
  expect(inviteVouchEvidence("twenty-five years, know her well")).toEqual({ durationMonths: 300, depth: "well" });
  expect(inviteVouchEvidence("twenty five and a half years, close friends")).toEqual({ durationMonths: 306, depth: "well" });
  expect(inviteVouchEvidence("thirty years and six months, know her well")).toEqual({ durationMonths: 366, depth: "well" });
  expect(inviteVouchEvidence("twelve years, know her well")).toEqual({ durationMonths: 144, depth: "well" });
});

test("inviteVouchEvidence reads decades as ten-year durations", () => {
  expect(inviteVouchEvidence("a decade, know her well")).toEqual({ durationMonths: 120, depth: "well" });
  expect(inviteVouchEvidence("two decades, close friends")).toEqual({ durationMonths: 240, depth: "well" });
  expect(inviteVouchEvidence("half a decade, know her well")).toEqual({ durationMonths: 60, depth: "well" });
  expect(inviteVouchEvidence("a decade and a half, know her well")).toEqual({ durationMonths: 180, depth: "well" });
  expect(inviteVouchEvidence("one and a half decades, close friends")).toEqual({ durationMonths: 180, depth: "well" });
  expect(inviteVouchEvidence("a couple of decades, know her well")).toEqual({ durationMonths: 240, depth: "well" });
  expect(inviteVouchEvidence("a decade and 6 months, know her well")).toEqual({ durationMonths: 126, depth: "well" });
  expect(inviteVouchEvidence("a decade and a quarter, know her well")).toEqual({ durationMonths: 150, depth: "well" });
  expect(inviteVouchEvidence("fifteen years, know her well")).toEqual({ durationMonths: 180, depth: "well" });
});

test("inviteVouchEvidence does not count a bare couple tail or a past-time tail as a second duration", () => {
  expect(inviteVouchEvidence("known her 2 years and a couple of times she helped me move, close")).toEqual({ durationMonths: 24, depth: "well" });
  expect(inviteVouchEvidence("known her 3 years and a couple of us hike every week, close")).toEqual({ durationMonths: 36, depth: "well" });
  expect(inviteVouchEvidence("known her 4 years and 2 years ago we were roommates, close")).toEqual({ durationMonths: 48, depth: "well" });
  expect(inviteVouchEvidence("known her 3 weeks and a couple of times we've hung out, close")).toEqual({ durationMonths: 0, depth: "well" });
  expect(inviteVouchEvidence("known her 10 days and 3 weeks ago she moved here, close")).toEqual({ durationMonths: 0, depth: "well" });
  expect(inviteVouchEvidence("known her 2 years and 3 months ago we met, close")).toEqual({ durationMonths: 24, depth: "well" });
  expect(inviteVouchEvidence("known her 2 years and 3 months back, close friends")).toEqual({ durationMonths: 24, depth: "well" });
  expect(inviteVouchEvidence("known her 2 years and 3 months earlier, close friends")).toEqual({ durationMonths: 24, depth: "well" });
  expect(inviteVouchEvidence("known her 2 years and 3 months prior, close friends")).toEqual({ durationMonths: 24, depth: "well" });
  expect(inviteVouchEvidence("known her 2 years and 3 months previously, close friends")).toEqual({ durationMonths: 24, depth: "well" });
  expect(inviteVouchEvidence("known her 3 weeks and a couple of weeks ago she moved, close")).toEqual({ durationMonths: 0, depth: "well" });
  expect(inviteVouchEvidence("known her 3 weeks and a couple of weeks later she moved, close")).toEqual({ durationMonths: 0, depth: "well" });
  expect(inviteVouchEvidence("known her 2 years and a quarter of our class knows her, close")).toEqual({ durationMonths: 24, depth: "well" });
  expect(inviteVouchEvidence("known her 2 years and a quarter year ago we moved, close")).toEqual({ durationMonths: 24, depth: "well" });
  expect(inviteVouchEvidence("known her 2 years and a quarter month later we moved, close")).toEqual({ durationMonths: 24, depth: "well" });
});

describe("invite vouch confirm and cancel accept a final mark", () => {
  function inviteWorld() {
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
    const { w, requests } = inviteWorld();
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
    const { w, requests } = inviteWorld();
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
    const { w, requests } = inviteWorld();
    await w.onboard("rae");
    await w.say("rae", "Invite my friend Ana");
    await w.say("rae", "2 years, well");
    const from = w.mark();
    await w.say("rae", "CONFIRM INVITE .");
    expect(requests).toHaveLength(1);
    expect(w.to("rae", from).some(message => /You can forward this invite link/.test(message.body))).toBe(true);
  });

  test("a spaced cancel mark clears the draft", async () => {
    const { w, requests } = inviteWorld();
    await w.onboard("rae");
    await w.say("rae", "Invite my friend Ana");
    await w.say("rae", "2 years, well");
    const from = w.mark();
    await w.say("rae", "CANCEL INVITE !");
    expect(w.to("rae", from).some(message => message.body === "I cleared your invitation request.")).toBe(true);
    await w.say("rae", "CONFIRM INVITE");
    expect(requests).toHaveLength(0);
  });

  test("a cancel after the link is issued does not claim the request was cleared", async () => {
    const { w, requests } = inviteWorld();
    await w.onboard("rae");
    await w.say("rae", "Invite my friend Ana");
    await w.say("rae", "2 years, well");
    await w.say("rae", "CONFIRM INVITE");
    expect(requests).toHaveLength(1);
    const from = w.mark();
    await w.say("rae", "CANCEL INVITE");
    expect(w.to("rae", from).some(message => message.body === "I cleared your invitation request.")).toBe(false);
    expect(w.to("rae", from).some(message => message.body === "There's no pending invitation request to clear.")).toBe(true);
    expect(requests).toHaveLength(1);
  });

  test("a cancel with no pending draft does not claim the request was cleared", async () => {
    const { w, requests } = inviteWorld();
    await w.onboard("rae");
    const from = w.mark();
    await w.say("rae", "CANCEL INVITE");
    expect(w.to("rae", from).some(message => message.body === "I cleared your invitation request.")).toBe(false);
    expect(w.to("rae", from).some(message => message.body === "There's no pending invitation request to clear.")).toBe(true);
    expect(requests).toHaveLength(0);
  });

  test("two final marks and a question stay unconfirmed", async () => {
    const { w, requests } = inviteWorld();
    await w.onboard("rae");
    await w.say("rae", "Invite my friend Ana");
    await w.say("rae", "2 years, well");
    await w.say("rae", "CONFIRM INVITE..");
    await w.say("rae", "CONFIRM INVITE?");
    expect(requests).toHaveLength(0);
    await w.say("rae", "CONFIRM INVITE!");
    expect(requests).toHaveLength(1);
  });
});

test("a direct vouch naming a colleague or housemate starts the invite draft", async () => {
  const requests: MemberInviteRequest[] = [];
  const w = new Mini([{ id: "rae", name: "Rae Kim", age: 30 }], {
    memberInviteTurnAllowed: () => true,
    issueMemberInvite: request => {
      requests.push(request);
      return { status: "issued", url: memberInvitationLink({ id: "ntwrk", domain: "ntwrk.party" }, "A".repeat(43)) };
    },
  });
  await w.onboard("rae");
  await w.say("rae", "Don't invite my colleague Alex.");
  await w.say("rae", "My colleague Alex would love this.");
  expect(w.to("rae").some(message => /How long and how well have you known Alex/.test(message.body))).toBe(false);
  await w.say("rae", "Invite my colleague Alex");
  expect(w.to("rae").some(message => /How long and how well have you known Alex/.test(message.body))).toBe(true);
  await w.say("rae", "2 years, well");
  await w.say("rae", "CONFIRM INVITE");
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ inviterId: "rae", firstName: "Alex", relationship: "coworker", durationMonths: 24, depth: "well", disposition: "issue" });
  await w.say("rae", "Invite my housemate Sam");
  expect(w.to("rae").some(message => /How long and how well have you known Sam/.test(message.body))).toBe(true);
  await w.say("rae", "1 year, well");
  await w.say("rae", "CONFIRM INVITE");
  expect(requests).toHaveLength(2);
  expect(requests[1]).toMatchObject({ inviterId: "rae", firstName: "Sam", relationship: "roommate", durationMonths: 12, depth: "well", disposition: "issue" });
});

test("directInviteVouch reads coworker and roommate synonyms as the same relationships", () => {
  expect(directInviteVouch("Invite my colleague Alex")).toEqual({ firstName: "Alex", relationship: "coworker" });
  expect(directInviteVouch("Invite my housemate Sam")).toEqual({ firstName: "Sam", relationship: "roommate" });
  expect(directInviteVouch("Invite my flatmate Sam")).toEqual({ firstName: "Sam", relationship: "roommate" });
  expect(directInviteVouch("Invite my co-worker Alex")).toEqual({ firstName: "Alex", relationship: "coworker" });
  expect(directInviteVouch("Invite my house-mate Sam")).toEqual({ firstName: "Sam", relationship: "roommate" });
  expect(directInviteVouch("Invite my flat-mate Sam")).toEqual({ firstName: "Sam", relationship: "roommate" });
  expect(directInviteVouch("Invite my flat mate Sam")).toEqual({ firstName: "Sam", relationship: "roommate" });
  expect(directInviteVouch("Invite my workmate Alex")).toEqual({ firstName: "Alex", relationship: "coworker" });
  expect(directInviteVouch("Invite my work mate Alex")).toEqual({ firstName: "Alex", relationship: "coworker" });
  expect(directInviteVouch("Invite my work-mate Alex")).toEqual({ firstName: "Alex", relationship: "coworker" });
  expect(directInviteVouch("Don't invite my colleague Alex.")).toBeUndefined();
  expect(directInviteVouch("My colleague Alex would love this.")).toBeUndefined();
  expect(directInviteVouch("Should I invite my colleague Alex?")).toBeUndefined();
});

test("directInviteVouch reads a qualified friend as a friend", () => {
  expect(directInviteVouch("Invite my close friend Anna")).toEqual({ firstName: "Anna", relationship: "friend" });
  expect(directInviteVouch("Invite my old friend Anna")).toEqual({ firstName: "Anna", relationship: "friend" });
  expect(directInviteVouch("Invite my childhood friend Anna")).toEqual({ firstName: "Anna", relationship: "friend" });
  expect(directInviteVouch("Invite my good friend Anna")).toEqual({ firstName: "Anna", relationship: "friend" });
  expect(directInviteVouch("Invite my longtime friend Anna")).toEqual({ firstName: "Anna", relationship: "friend" });
  expect(directInviteVouch("Invite my long-time friend Anna")).toEqual({ firstName: "Anna", relationship: "friend" });
  expect(directInviteVouch("Don't invite my close friend Anna.")).toBeUndefined();
  expect(directInviteVouch("My close friend Anna would love this.")).toBeUndefined();
});

test("directInviteVouch reads a partner and an in-law as family", () => {
  expect(directInviteVouch("Invite my partner Sam")).toEqual({ firstName: "Sam", relationship: "family" });
  expect(directInviteVouch("Invite my girlfriend Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  expect(directInviteVouch("Invite my boyfriend Ben")).toEqual({ firstName: "Ben", relationship: "family" });
  expect(directInviteVouch("Invite my fiancée Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  expect(directInviteVouch("Invite my sister-in-law Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  expect(directInviteVouch("Invite my brother-in-law Ben")).toEqual({ firstName: "Ben", relationship: "family" });
  expect(directInviteVouch("Don't invite my partner Sam.")).toBeUndefined();
  expect(directInviteVouch("My partner Sam would love this.")).toBeUndefined();
});

test("directInviteVouch reads the remaining immediate family as family", () => {
  expect(directInviteVouch("Invite my daughter-in-law Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  expect(directInviteVouch("Invite my son-in-law Ben")).toEqual({ firstName: "Ben", relationship: "family" });
  expect(directInviteVouch("Invite my stepmother Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  expect(directInviteVouch("Invite my stepfather Ben")).toEqual({ firstName: "Ben", relationship: "family" });
  expect(directInviteVouch("Invite my stepdaughter Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  expect(directInviteVouch("Invite my stepson Ben")).toEqual({ firstName: "Ben", relationship: "family" });
  expect(directInviteVouch("Invite my granddaughter Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  expect(directInviteVouch("Invite my grandson Ben")).toEqual({ firstName: "Ben", relationship: "family" });
  expect(directInviteVouch("Invite my grandparent Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  expect(directInviteVouch("Invite my grandchild Ben")).toEqual({ firstName: "Ben", relationship: "family" });
  expect(directInviteVouch("Don't invite my daughter-in-law Ana.")).toBeUndefined();
  expect(directInviteVouch("My stepmother Ana would love this.")).toBeUndefined();
});

test("directInviteVouch reads a qualified sibling as family", () => {
  expect(directInviteVouch("Invite my older sister Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  expect(directInviteVouch("Invite my younger brother Ben")).toEqual({ firstName: "Ben", relationship: "family" });
  expect(directInviteVouch("Invite my little sister Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  expect(directInviteVouch("Invite my big brother Ben")).toEqual({ firstName: "Ben", relationship: "family" });
  expect(directInviteVouch("Invite my twin sister Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  expect(directInviteVouch("Invite my step-sister Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  expect(directInviteVouch("Invite my stepsister Ana")).toEqual({ firstName: "Ana", relationship: "family" });
  expect(directInviteVouch("Invite my half-brother Ben")).toEqual({ firstName: "Ben", relationship: "family" });
  expect(directInviteVouch("Invite my half-friend Ana")).toBeUndefined();
  expect(directInviteVouch("Invite my step workmate Ben")).toBeUndefined();
  expect(directInviteVouch("Invite my olderbrother Ben")).toBeUndefined();
  expect(directInviteVouch("Don't invite my older sister Ana.")).toBeUndefined();
  expect(directInviteVouch("My older sister Ana would love this.")).toBeUndefined();
});
