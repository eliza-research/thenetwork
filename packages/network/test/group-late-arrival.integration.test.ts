import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { publicAppId, HOUR, MINUTE, SimClock } from "@thenetwork/core";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import type { SendRequest } from "../../blooio/src/types.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { lateArrivalNotice } from "../../core/src/generated/groupLateArrival.ts";
import { lateArrivalDeliveryId, parseLateArrivalDeliveryId, parseLateArrivalReport } from "../src/group-late-arrival.ts";
import { storedLateArrivalCurrent } from "../src/network.ts";
import { copy } from "../src/copy.ts";
import { Mini, START } from "./mini.ts";
import { safetyInfo } from "../../../apps/observatory/src/health.ts";

const climber = (id: string, name: string) => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"],
  wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }] });
const pairNotice = "The person you are meeting is running late.";

test("queued arrival notices retain their original app binding after the migration", () => {
  const booking = { oppId: "group:1", meetingAt: 1000, revision: 1, from: "a", to: "b" };
  expect(parseLateArrivalDeliveryId("group-late:friends:group%3A1:1000:1:a:b")).toEqual({ ...booking, app: "friendship" });
  expect(parseLateArrivalDeliveryId("group-late:friendship:group%3A1:1000:1:a:b")).toEqual({ ...booking, app: "friendship" });
  expect(parseLateArrivalDeliveryId("group-late:friends:group%3A1:1000:01:a:b")).toBeUndefined();
  expect(parseLateArrivalDeliveryId("group-late:invalid:group%3A1:1000:1:a:b")).toBeUndefined();
});

async function booked(participants = ["a", "b", "c"]) {
  const world = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito"), climber("c", "Cy Moss"), climber("d", "Dee Park")],
    { lateArrivalTurnAllowed: (memberId, messageId) => messageId.startsWith(`signed:${memberId}:`) });
  await world.onboard("a", "b", "c", "d");
  const oppId = world.propose(participants);
  await world.answerProbes(participants);
  const saved = world.net.exportState();
  const opp = saved.opps.find(o => o.id === oppId)!;
  expect(opp).toMatchObject({ stage: "scheduled", bookedTold: expect.arrayContaining(participants) });
  return { world, oppId, meetingAt: opp.meetingAt! };
}

function lateNotices(world: Mini, from: number) {
  return world.sent.slice(from).filter(message => message.body === lateArrivalNotice);
}

function report(world: Mini, id: string, body = "I’m running late.", source?: "mcp") {
  return world.net.onInbound({ id, body, memberId: "a", channel: "sms", ts: world.clock.now(), source });
}

test("one exact signed report reaches only booked group recipients and survives restart", async () => {
  const { world, oppId, meetingAt } = await booked();
  const mark = world.mark();
  world.clock.set(meetingAt - HOUR - 1);
  await report(world, "signed:a:early");
  expect(lateNotices(world, mark)).toHaveLength(0);

  world.clock.set(meetingAt - HOUR);
  await report(world, "unsigned:a:report");
  await report(world, "signed:a:assistant", undefined, "mcp");
  await report(world, "signed:a:request", "tell them I'm running late");
  expect(lateNotices(world, mark)).toHaveLength(0);

  await expect(report(world, "signed:a:report")).resolves.toBe("handled");
  const notices = lateNotices(world, mark);
  expect(notices.map(notice => notice.to).sort()).toEqual(["b", "c"]);
  expect(notices.every(notice => !notice.reply && notice.meta.proposalId === oppId)).toBe(true);

  world.restart();
  world.clock.set(meetingAt + 29 * MINUTE);
  await expect(report(world, "signed:a:repeat", "RUNNING LATE")).resolves.toBe("handled");
  expect(lateNotices(world, mark)).toHaveLength(2);

  const binding = { app: "ntwrk", oppId, meetingAt, revision: 0, from: "a", to: "b" };
  expect(parseLateArrivalDeliveryId(lateArrivalDeliveryId(binding))).toEqual(binding);
  const deliveredBooking = (id: string) => ["a", "b", "c"].includes(id);
  expect(storedLateArrivalCurrent(world.net.exportState(), binding, world.clock.now(), deliveredBooking)).toBe(true);
  expect(storedLateArrivalCurrent(world.net.exportState(), binding, meetingAt + 30 * MINUTE, deliveredBooking)).toBe(false);

  const changed = world.net.exportState();
  const opp = changed.opps.find(o => o.id === oppId)!;
  opp.scheduleRevision = 2;
  expect(storedLateArrivalCurrent(changed, binding, world.clock.now(), deliveredBooking)).toBe(false);
  opp.scheduleRevision = 0;
  changed.members.find(m => m.id === "a")!.optedOut = true;
  expect(storedLateArrivalCurrent(changed, binding, world.clock.now(), deliveredBooking)).toBe(false);
});

test("future-tense late warnings, 'late by N min', and 3-digit ETAs reach the booked group and obey signed/window gates", async () => {
  for (const body of [
    "I’ll be 10 minutes late",
    "I will be 10 minutes late",
    "I’m going to be 20 minutes late",
    "I’ll be late",
    "sorry, running late by 20 min",
    "I’m running 120 minutes late",
    "I’m running 10 minutes behind",
    "I’m running 10 minutes behind schedule",
    "I’m running behind",
    "I’m running a bit late",
    "running a little late",
    "I’ll be a bit late",
    "I’ll be a little late",
    "I’m running a little bit late",
    "I’m running an hour late",
    "I’ll be half an hour late",
    "sorry, running late by an hour",
    "I’m running an hour and a half late",
    "I’ll be an hour and 30 minutes late",
    "I’m running 1 hour 30 minutes late",
    "sorry, running late by an hour and a half",
    "I’m running an hour and a quarter late",
    "sorry, running late by an hour and a quarter",
    "I’ll be 1 and a half hours late",
  ]) {
    const { world, oppId, meetingAt } = await booked();
    const mark = world.mark();
    world.clock.set(meetingAt - HOUR);
    await report(world, "unsigned:a:future", body);
    expect(lateNotices(world, mark)).toHaveLength(0);
    await expect(report(world, "signed:a:future", body)).resolves.toBe("handled");
    const notices = lateNotices(world, mark);
    expect(notices.map(notice => notice.to).sort(), body).toEqual(["b", "c"]);
    expect(notices.every(notice => !notice.reply && notice.meta.proposalId === oppId), body).toBe(true);
  }

  expect(parseLateArrivalReport("running a couple minutes late")).toEqual({ isLate: true, etaMinutes: 2 });
  expect(parseLateArrivalReport("sorry, a couple of minutes late")).toEqual({ isLate: true, etaMinutes: 2 });
  expect(parseLateArrivalReport("I’m a couple minutes behind schedule")).toEqual({ isLate: true, etaMinutes: 2 });
  expect(parseLateArrivalReport("I’m running a bit late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("running a little late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("I’m running 10 minutes behind schedule")).toEqual({ isLate: true, etaMinutes: 10 });
  expect(parseLateArrivalReport("running behind schedule")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("I’m behind schedule on rent")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("I’m behind schedule")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("I am behind schedule")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("sorry, behind schedule")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("I’ll be a bit late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("I’ll be a little late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("running a little bit late")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("I’m running a bit late, 10 min")).toEqual({ isLate: true, etaMinutes: 10 });
  expect(parseLateArrivalReport("I’ll be a bit late (20 min)")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("I’ll be there in an hour")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("I was running a bit late")).toEqual({ isLate: false });

  expect(parseLateArrivalReport("I’m running an hour late")).toEqual({ isLate: true, etaMinutes: 60 });
  expect(parseLateArrivalReport("I’ll be half an hour late")).toEqual({ isLate: true, etaMinutes: 30 });
  expect(parseLateArrivalReport("I’m running half hour late")).toEqual({ isLate: true, etaMinutes: 30 });
  expect(parseLateArrivalReport("I’ll be half-hour late")).toEqual({ isLate: true, etaMinutes: 30 });
  expect(parseLateArrivalReport("sorry, running late by half hour")).toEqual({ isLate: true, etaMinutes: 30 });
  expect(parseLateArrivalReport("I’ll be there in half hour")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("I’m running an hour and a half late")).toEqual({ isLate: true, etaMinutes: 90 });
  expect(parseLateArrivalReport("I’ll be an hour and 30 minutes late")).toEqual({ isLate: true, etaMinutes: 90 });
  expect(parseLateArrivalReport("I’m running 1 hour 30 minutes late")).toEqual({ isLate: true, etaMinutes: 90 });
  expect(parseLateArrivalReport("I’m running an hour and 5 minutes late")).toEqual({ isLate: true, etaMinutes: 65 });
  expect(parseLateArrivalReport("I’m running an hour and a quarter late")).toEqual({ isLate: true, etaMinutes: 75 });
  expect(parseLateArrivalReport("sorry, running late by an hour and a quarter")).toEqual({ isLate: true, etaMinutes: 75 });
  expect(parseLateArrivalReport("I’ll be a quarter of an hour late")).toEqual({ isLate: true, etaMinutes: 15 });
  expect(parseLateArrivalReport("I’m running three quarters of an hour late")).toEqual({ isLate: true, etaMinutes: 45 });
  expect(parseLateArrivalReport("sorry, running late by half of an hour")).toEqual({ isLate: true, etaMinutes: 30 });
  expect(parseLateArrivalReport("I’ll be there in three quarters of an hour")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("running 10 mins late thanks")).toEqual({ isLate: true, etaMinutes: 10 });
  expect(parseLateArrivalReport("running late, thank you")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("running 10 mins late, thanks!")).toEqual({ isLate: true, etaMinutes: 10 });
  expect(parseLateArrivalReport("running late, thanks so much")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("I’m late, thank you so much")).toEqual({ isLate: true });
  expect(parseLateArrivalReport("running 10 mins late, thanks a lot")).toEqual({ isLate: true, etaMinutes: 10 });
  expect(parseLateArrivalReport("I’m running late, very thanks")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("I’ll be 1 and a half hours late")).toEqual({ isLate: true, etaMinutes: 90 });
  expect(parseLateArrivalReport("I’m running 2 and a half hours late")).toEqual({ isLate: true, etaMinutes: 90 });
  expect(parseLateArrivalReport("I’ll be there in an hour")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("I’ll be there in an hour and a half")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("I’ll be there in an hour and a quarter")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("I’ll be there in 1 and a half hours")).toEqual({ isLate: false });
  const { world, meetingAt } = await booked();
  const mark = world.mark();
  world.clock.set(meetingAt - HOUR);
  for (const ignored of [
    "tell them I’m running late",
    "I’ll be there in 10 minutes",
    "I won't be late",
  ]) {
    await report(world, `signed:a:ignored:${ignored.length}`, ignored);
  }
  expect(lateNotices(world, mark)).toHaveLength(0);

  world.clock.set(meetingAt + 35 * MINUTE);
  const afterWindow = world.mark();
  await report(world, "signed:a:late-window-closed", "I’ll be 10 minutes late");
  expect(lateNotices(world, afterWindow)).toHaveLength(0);
  expect(world.sent.slice(afterWindow).filter(m => m.to === "b" || m.to === "c")).toHaveLength(0);
});

test("present-tense late statements reach the booked group", async () => {
  for (const body of [
    "I’m late",
    "sorry, I’m late",
    "I am late",
    "I’m late by 10 minutes",
    "I’m so late",
    "sorry I’m so late",
    "I’m really late",
    "I’m very late",
    "I’m a bit late",
    "I’m a little late",
    "I’m delayed",
    "sorry, I’m delayed",
    "I’m delayed by 10 minutes",
    "delayed ten minutes",
    "my train is delayed",
    "train delayed by an hour",
  ]) {
    const { world, oppId, meetingAt } = await booked();
    const mark = world.mark();
    world.clock.set(meetingAt - HOUR);
    await report(world, "unsigned:a:present", body);
    expect(lateNotices(world, mark), body).toHaveLength(0);
    await expect(report(world, "signed:a:present", body)).resolves.toBe("handled");
    const notices = lateNotices(world, mark);
    expect(notices.map(notice => notice.to).sort(), body).toEqual(["b", "c"]);
    expect(notices.every(notice => !notice.reply && notice.meta.proposalId === oppId), body).toBe(true);
  }

  const { world, meetingAt } = await booked();
  const mark = world.mark();
  world.clock.set(meetingAt - HOUR);
  expect(parseLateArrivalReport("I’m delayed by 10 minutes")).toEqual({ isLate: true, etaMinutes: 10 });
  expect(parseLateArrivalReport("delayed ten minutes")).toEqual({ isLate: true, etaMinutes: 10 });
  expect(parseLateArrivalReport("train delayed by an hour")).toEqual({ isLate: true, etaMinutes: 60 });
  expect(parseLateArrivalReport("I’m delayed on rent")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("train was delayed yesterday")).toEqual({ isLate: false });
  for (const ignored of [
    "I’m not late",
    "I’m not delayed",
    "I was late yesterday",
    "if I’m late, start without me",
  ]) {
    await report(world, `signed:a:present-ignored:${ignored.length}`, ignored);
  }
  expect(lateNotices(world, mark)).toHaveLength(0);
});

test("spelled-out late amounts reach the booked group", async () => {
  for (const body of [
    "I'm running ten minutes late",
    "I'll be twenty minutes late",
    "I'm running fifteen minutes late",
    "I'm running five minutes late",
    "I'm running thirty minutes late",
    "I'm running ten minutes behind",
    "I'm late by ten minutes",
    "I'm running two hours late",
    "I'm running twenty-five minutes late",
    "I'm running twenty five minutes late",
    "I'm running one hour and thirty minutes late",
    "I'll be two and a half hours late",
    "I'm running ten minutes late, sorry",
    "sorry, running late by twenty min",
  ]) {
    const { world, oppId, meetingAt } = await booked();
    const mark = world.mark();
    world.clock.set(meetingAt - HOUR);
    await report(world, "unsigned:a:spelled", body);
    expect(lateNotices(world, mark)).toHaveLength(0);
    await expect(report(world, "signed:a:spelled", body)).resolves.toBe("handled");
    const notices = lateNotices(world, mark);
    expect(notices.map(notice => notice.to).sort(), body).toEqual(["b", "c"]);
    expect(notices.every(notice => !notice.reply && notice.meta.proposalId === oppId), body).toBe(true);
  }

  expect(parseLateArrivalReport("I'm running ten minutes late")).toEqual({ isLate: true, etaMinutes: 10 });
  expect(parseLateArrivalReport("I'll be twenty minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  expect(parseLateArrivalReport("I'm running twenty-five minutes late")).toEqual({ isLate: true, etaMinutes: 25 });
  expect(parseLateArrivalReport("I'm running five minutes late")).toEqual({ isLate: true, etaMinutes: 5 });
  expect(parseLateArrivalReport("I'm running two hours late")).toEqual({ isLate: true, etaMinutes: 90 });
  expect(parseLateArrivalReport("I'm running one hour and thirty minutes late")).toEqual({ isLate: true, etaMinutes: 90 });
  expect(parseLateArrivalReport("I'll be two and a half hours late")).toEqual({ isLate: true, etaMinutes: 90 });
  expect(parseLateArrivalReport("I'm running thirteen minutes late")).toEqual({ isLate: true, etaMinutes: 13 });
  expect(parseLateArrivalReport("I'll be nineteen minutes late")).toEqual({ isLate: true, etaMinutes: 19 });
  expect(parseLateArrivalReport("I'm running twenty-one minutes late")).toEqual({ isLate: true, etaMinutes: 21 });
  expect(parseLateArrivalReport("I'm running twenty one minutes late")).toEqual({ isLate: true, etaMinutes: 21 });
  expect(parseLateArrivalReport("I'm running forty-two minutes late")).toEqual({ isLate: true, etaMinutes: 42 });
  expect(parseLateArrivalReport("I'm running sixty minutes late")).toEqual({ isLate: true, etaMinutes: 60 });
  expect(parseLateArrivalReport("I'm running ten meetings late")).toEqual({ isLate: false });
  expect(parseLateArrivalReport("One meeting is late")).toEqual({ isLate: false });
});

test("late reports with a trailing apology reach the booked group", async () => {
  for (const body of [
    "I’m late, sorry",
    "I’m running late, sorry",
    "running late, sorry",
    "I’ll be late, sorry",
    "I’m running late, sorry!",
    "running late, so sorry",
    "running late, really sorry",
    "I’m late, very sorry",
  ]) {
    const { world, oppId, meetingAt } = await booked();
    const mark = world.mark();
    world.clock.set(meetingAt - HOUR);
    await report(world, "unsigned:a:trailing-sorry", body);
    expect(lateNotices(world, mark), body).toHaveLength(0);
    await expect(report(world, "signed:a:trailing-sorry", body)).resolves.toBe("handled");
    const notices = lateNotices(world, mark);
    expect(notices.map(notice => notice.to).sort(), body).toEqual(["b", "c"]);
    expect(notices.every(notice => !notice.reply && notice.meta.proposalId === oppId), body).toBe(true);
  }

  const { world, meetingAt } = await booked();
  const mark = world.mark();
  world.clock.set(meetingAt - HOUR);
  for (const ignored of [
    "I’m not late, sorry",
    "tell them I’m late, sorry",
    "if I’m late, sorry, start without me",
  ]) {
    await report(world, `signed:a:trailing-sorry-ignored:${ignored.length}`, ignored);
  }
  expect(lateNotices(world, mark)).toHaveLength(0);
});

test("late reports with a trailing thanks reach the booked group", async () => {
  for (const body of [
    "I’m late, thanks",
    "I’m running late, thanks",
    "running late, thanks",
    "I’ll be late, thanks",
    "I’m running late, thanks!",
    "running late, thank you",
    "I’m late, thank you",
    "running 10 mins late thanks",
  ]) {
    const { world, oppId, meetingAt } = await booked();
    const mark = world.mark();
    world.clock.set(meetingAt - HOUR);
    await report(world, "unsigned:a:trailing-thanks", body);
    expect(lateNotices(world, mark), body).toHaveLength(0);
    await expect(report(world, "signed:a:trailing-thanks", body)).resolves.toBe("handled");
    const notices = lateNotices(world, mark);
    expect(notices.map(notice => notice.to).sort(), body).toEqual(["b", "c"]);
    expect(notices.every(notice => !notice.reply && notice.meta.proposalId === oppId), body).toBe(true);
  }

  const { world, meetingAt } = await booked();
  const mark = world.mark();
  world.clock.set(meetingAt - HOUR);
  for (const ignored of [
    "I’m not late, thanks",
    "tell them I’m late, thanks",
    "if I’m late, thanks, start without me",
  ]) {
    await report(world, `signed:a:trailing-thanks-ignored:${ignored.length}`, ignored);
  }
  expect(lateNotices(world, mark)).toHaveLength(0);
});

test("a direct report with overlapping bookings leaves both groups untouched", async () => {
  const { world, oppId, meetingAt } = await booked();
  world.clock.set(meetingAt);
  const saved = world.net.exportState();
  const opp = saved.opps.find(opportunity => opportunity.id === oppId)!;
  saved.opps.push({ ...opp, id: "second-current-group" });
  world.net.importState(saved);
  const mark = world.mark();
  await report(world, "signed:a:ambiguous");
  expect(lateNotices(world, mark)).toHaveLength(0);
  expect(world.net.exportState().opps.every(o => !o.lateArrivalReported)).toBe(true);
});

test("an exact signed report reaches only the other booked person", async () => {
  const { world, oppId, meetingAt } = await booked(["a", "b"]);
  world.clock.set(meetingAt);
  const mark = world.mark();
  const state = world.net.exportState();
  state.opps.find(o => o.id === oppId)!.kind = "group";
  world.net.importState(state);
  await report(world, "signed:a:incomplete-group");
  expect(world.sent.slice(mark).filter(message => message.body === pairNotice)).toHaveLength(0);
  expect(lateNotices(world, mark)).toHaveLength(0);
  expect(world.net.exportState().opps.every(o => !o.lateArrivalReported)).toBe(true);

  state.opps.find(o => o.id === oppId)!.kind = "intro";
  world.net.importState(state);
  await expect(report(world, "signed:a:pair")).resolves.toBe("handled");
  world.restart();
  await expect(report(world, "signed:a:pair-repeat")).resolves.toBe("handled");
  expect(world.sent.slice(mark).filter(message => message.body === pairNotice).map(message => message.to)).toEqual(["b"]);
});

test("only a direct, signed delay report reaches the other booked person", async () => {
  const { world, meetingAt } = await booked(["a", "b"]);
  world.clock.set(meetingAt - 10 * MINUTE);
  const mark = world.mark();
  const received = () => world.sent.slice(mark).filter(message => message.to === "b").map(message => message.body);
  for (const [index, body] of [
    "Are you delayed?",
    "train was delayed yesterday",
    "I’m delayed on rent",
    "If my bus is delayed, start without me",
    "Her bus is delayed",
    "I might be delayed",
    "I’m delayed, call me @private_handle",
  ].entries()) {
    await report(world, `unsigned:a:delay:${index}`, body);
    await report(world, `signed:a:delay:${index}`, body);
    expect(received(), body).toEqual([]);
  }
  const body = "I’ll be delayed by 15 minutes";
  await report(world, "unsigned:a:delay", body);
  expect(received()).toEqual([]);
  await report(world, "signed:a:delay", body);
  expect(received()).toEqual([pairNotice]);
  expect(parseLateArrivalReport(body)).toEqual({ isLate: true, etaMinutes: 15 });
  expect(parseLateArrivalReport("I will be delayed")).toEqual({ isLate: true });
});

test.each([
  ["running 1 and a quarter hours late", 75],
  ["I’ll be one and a quarter hours late", 75],
  ["running two and quarter hrs late", 90],
  ["late by an hour and a quarter", 75],
  ["LATE BY AN HOUR AND A QUARTER", 75],
])("a quarter-hour report uses only the signed, anonymous notice for %s", async (body, etaMinutes) => {
  const { world, meetingAt } = await booked(["a", "b"]);
  world.clock.set(meetingAt - 10 * MINUTE);
  const mark = world.mark();
  const received = () => world.sent.slice(mark).filter(message => message.to === "b").map(message => message.body);
  await report(world, "unsigned:a:quarter", body);
  expect(received()).toEqual([]);
  await report(world, "signed:a:quarter", body);
  expect(received()).toEqual([pairNotice]);
  expect(parseLateArrivalReport(body)).toEqual({ isLate: true, etaMinutes });
});

test("asking about a trip cannot announce the sender’s own arrival", async () => {
  const { world, meetingAt } = await booked(["a", "b"]);
  world.clock.set(meetingAt - 10 * MINUTE);
  const mark = world.mark();
  const received = () => world.sent.slice(mark).filter(message => message.to === "b").map(message => message.body);
  for (const [index, body] of [
    "Are you on the way in 15 minutes?",
    "Will you be there in fifteen minutes",
    "Are you running 10 minutes late?",
    "On the way?",
    "15 minutes out?",
  ].entries()) {
    await report(world, `unsigned:a:trip:${index}`, body);
    await report(world, `signed:a:trip:${index}`, body);
    expect(received(), body).toEqual([]);
  }
  await report(world, "signed:a:travel", "I’m on the way in 15 minutes. Are you nearby?");
  expect(received()).toEqual(["Ana is on the way (about 15 min out)."]);
});

test("a question, history or third-person estimate cannot trigger a named relay", async () => {
  const { world, meetingAt } = await booked(["a", "b"]);
  world.clock.set(meetingAt - 10 * MINUTE);
  const mark = world.mark();
  for (const [index, body] of [
    "Don't share my ETA 10 min",
    'She said "ETA 10 min"',
    "ETA 10 min, right?",
    "Pizza ETA 10 min",
    "Don’t tell anyone I’m running a bit late",
    "She is running a bit late",
    "I was running a bit late",
    "Is Ben running a bit late",
    "My rent is going to be a bit late",
    "Do not tell them I am running a couple of minutes late",
    "Are you running a couple of minutes late?",
    "She is running a couple of minutes late",
    "I was running a couple of minutes late yesterday",
    "Will you be there in a couple minutes?",
    "Are you running one and a quarter hours late?",
    "I was running an hour and a quarter late yesterday",
    "She is running one and a quarter hours late",
    "If I am running one and a quarter hours late, we should cancel",
    "Do not tell anyone I am running an hour and a quarter late",
    "Will you be there in one and a quarter hours?",
    "Are you on the way in one and a quarter hours?",
    "She is on the way, one and a quarter hours out",
    "Do not tell them I am on the way in one and a quarter hours",
  ].entries()) {
    await report(world, `unsigned:a:quarter:${index}`, body);
    await report(world, `signed:a:quarter:${index}`, body);
    expect(world.sent.slice(mark).filter(message => message.to === "b"), body).toEqual([]);
  }
});

test("a quarter-hour en-route estimate stays in meetup coordination", async () => {
  const { world, meetingAt } = await booked(["a", "b"]);
  world.clock.set(meetingAt - 10 * MINUTE);
  const mark = world.mark();
  const body = "be there in one and a quarter hours";
  expect(parseLateArrivalReport(body)).toEqual({ isLate: false });
  await report(world, "signed:a:en-route", body);
  expect(world.sent.slice(mark).filter(message => message.to === "b").map(message => message.body))
    .toEqual(["Ana is on the way (about 75 min out)."]);
});

const firstPersonArrivalCases = {
  "onsite-first-person-direct": { text: "I got here.", arrived: true },
  "onsite-first-person-plural": { text: "We’re here.", arrived: true },
  "onsite-first-person-conditional": { text: "If we are here by 6, we can order.", arrived: false },
  "onsite-first-person-quoted": { text: "Jo texted ‘I got here’.", arrived: false },
  "onsite-first-person-history": { text: "When I walked in last week, it was empty.", arrived: false },
  "onsite-first-person-past": { text: "I walked in last week.", arrived: false },
  "onsite-first-person-third-person": { text: "They were here earlier.", arrived: false },
  "onsite-first-person-separate-cue": { text: "When I walked in last week, it was empty. We’re outside.", arrived: true },
} as const;

test.skipIf(!pgAvailable).each([
  { size: 3, finish: "deadline" },
  { size: 3, finish: "receipt" },
  { size: 2, finish: "sent" },
  { size: 2, finish: "migrated" },
  { size: 2, finish: "eta-context" },
  { size: 2, finish: "receipt" },
  { size: 2, finish: "panic" },
  { size: 2, finish: "onsite-panic" },
  { size: 2, finish: "onsite-panic-unreceipted" },
  { size: 2, finish: "onsite-stale" },
  { size: 3, finish: "onsite-looking" },
  { size: 3, finish: "onsite-digest-pre-brief" },
  { size: 3, finish: "onsite-digest-ack" },
  { size: 3, finish: "onsite-digest-retry" },
  { size: 4, finish: "group-met-partial" },
  { size: 4, finish: "group-met-roster" },
  { size: 4, finish: "group-met-reciprocal" },
  { size: 4, finish: "group-met-mixed-locate" },
  { size: 4, finish: "group-met-locate-control" },
  { size: 2, finish: "pair-met" },
  ...Object.entries(firstPersonArrivalCases).map(([finish, firstPerson]) => ({ size: 2, finish, firstPerson })),
])("the signed arrival turn uses current booking authority for $size members ($finish)", async ({ size, finish, ...scenario }) => {
  const url = await migratedDb("group_late");
  const sql = new SQL(url);
  const app = APPS.friendship;
  const key = "synthetic-late-arrival-turn-signing-key";
  const staffToken = "synthetic-late-arrival-staff-token";
  const clock = new SimClock(START);
  const calls: SendRequest[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550280", clock, log: () => {}, provider: {
    kind: "sim",
    send: async request => {
      calls.push(request);
      return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
    },
  } });
  const service = new NetworkService({ url, clock, log: () => {}, adapter: () => adapter, photoStorage: null,
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: key }, networks: [{ id: "friendship:nyc", matchingEnabled: false }],
    tokens: `safety@friendship:${staffToken}` });
  let signedServer: HttpServer | undefined;
  try {
    await service.start();
    signedServer = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: request => service.fetch(request) });
    const signedOrigin = signedServer.url;
    const phones = ["+12125550281", "+12125550282", "+12125550283", "+12125550284"].slice(0, size);
    const names = ["Ana Diaz", "Ben Ito", "Cy Moss", "Dee Park"].slice(0, size);
    const members = [];
    for (const [index, e164] of phones.entries()) {
      const name = names[index]!;
      const joined = await service.accounts.join(app, { e164, personId: null }, { firstName: name, age: 30, consent: { sms: true, wording: app.consent.text } });
      if (!joined.ok) throw new Error(`Fixture join refused for ${name}`);
      members.push(climber(joined.membership.memberId, name));
      for (const check of ["age", "liveness"]) {
        const response = await service.fetch(new Request(`http://127.0.0.1/apps/friendship/members/${encodeURIComponent(joined.membership.memberId)}/verify`, {
          method: "POST", headers: { authorization: `Bearer ${staffToken}`, "content-type": "application/json" },
          body: JSON.stringify({ check, result: "pass", note: "Late arrival fixture" }),
        }));
        expect(await response.json()).toEqual({ ok: true });
      }
    }
    const ids = members.map(member => member.id);
    const [from, ...recipients] = ids as [string, ...string[]];
    const world = new Mini(members, { app: app.id, plans: false, growth: false });
    world.verify(...ids);
    await world.onboard(...ids);
    const oppId = world.propose(ids);
    await world.answerProbes(ids);
    const state = world.net.exportState();
    const opp = state.opps.find(p => p.id === oppId)!;
    const meetingAt = opp.meetingAt!;
    expect(opp).toMatchObject({ stage: "scheduled", bookedTold: expect.arrayContaining(ids) });
    const rt = service.runtimes.get("friendship:nyc")!;
    const initialLeadMinutes = finish === "onsite-digest-pre-brief" ? 51
      : finish === "onsite-looking" || finish.startsWith("onsite-digest") ? 21 : 1;
    clock.set(meetingAt - initialLeadMinutes * MINUTE);
    for (const phone of phones) await adapter.engaged(phone);
    await sql`update network.members set prefs=prefs || ${{ quietHours: [0, 0] }}::jsonb where app_id=${app.id}`;
    const bookingNotice = (index: number, bookedId = oppId) => {
      const memberId = ids[index]!;
      const id = `fixture-group-booking:${bookedId}:${memberId}`;
      rt.unit.sends.push({ id, memberId, to: phones[index], kind: "transactional", type: "proposal", oppId: bookedId,
        body: "Your climbing session is booked at the park.", bookingRoster: ids, proactive: false, system: false, ts: clock.now() });
      return id;
    };
    await rt.unitOfWork(net => {
      net.importState({ ...net.exportState(), members: state.members, opps: state.opps });
      for (let index = 0; index < size - 1; index++) bookingNotice(index);
    });
    const turnAt = async (messageId: string, text: string, from: string, receivedAt = clock.now()) => {
      const body = JSON.stringify({ messageId, channel: "blooio", from, to: null, text,
        transport: "imessage", receivedAt, app: publicAppId(app.id) } satisfies TurnRequest);
      const headers = await svcSign(key, { method: "POST", path: TURN_PATH, body, id: messageId, nowS: Math.floor(clock.now() / 1000) });
      return fetch(new URL(TURN_PATH, signedOrigin), { method: "POST", headers, body });
    };
    const reportAt = (messageId: string, receivedAt = clock.now()) => turnAt(messageId, "I'm running late.", phones[0]!, receivedAt);
    // spec/groupLateArrival.md, "Relay one direct report for one current booked meeting"
    const notice = size === 2 ? pairNotice : lateArrivalNotice;
    const sentNotices = () => calls.filter(call => call.text === notice).map(call => call.to);
    expect(calls.filter(call => call.idempotencyKey.startsWith("tn:fixture-group-booking:"))).toHaveLength(size - 1);
    const receiveLastBooking = async () => {
      const lastBooking = await rt.unitOfWork(() => bookingNotice(size - 1));
      expect(await adapter.queue.statusOf(lastBooking)).toBe("sent");
      return lastBooking;
    };
    if (finish.startsWith("group-met-") || finish === "pair-met") {
      await receiveLastBooking();
      await rt.unitOfWork(net => {
        net.importState({ ...net.exportState(), meetups: state.meetups });
      });
      const currentMeetup = async () => {
        const meetup = (await rt.pg.load())?.meetups?.meetups.find(item => item.meetupId === oppId);
        if (!meetup) throw new Error("Expected the current booking");
        return meetup;
      };
      clock.set(meetingAt + 5 * MINUTE);
      expect(await currentMeetup()).toMatchObject({ closed: false, met: false, confirmed: ids, arrivedIds: [] });
      // spec/meetupArrival.md, "Arrival relays require confirmed adults, active arrival phase, and clean safety checks"
      if (finish === "group-met-mixed-locate" || finish === "group-met-locate-control") {
        if (finish === "group-met-mixed-locate") {
          for (const [index, nonCurrent] of [
            'Ben said "can’t find Dee" earlier. I’m with Ben now.',
            "If I can't find Dee, I'll call. I'm with Ben now.",
            'I’m with Ben now; Ben said "can’t find Dee".',
            "I'm with Ben now; if I can't find Dee, I'll call.",
            "I'm with Ben now; can't find parking.",
            "I'm with family now; can't find Dee.",
            "I'm with Ben now; can't find Ben.",
          ].entries()) {
            const before = calls.length;
            const response = await turnAt(`synthetic-noncurrent-locate-${index}`, nonCurrent, phones[0]!);
            expect(response.status).toBe(200);
            expect(await response.json()).toMatchObject({ outcome: "handled", replies: [] });
            expect(calls.slice(before)).toEqual([]);
          }
        }
        const before = calls.length;
        const locate = finish === "group-met-mixed-locate"
          ? "I'm with Ben now; can't find Dee."
          : "Can't find Dee.";
        const response = await turnAt("synthetic-group-current-locate", locate, phones[0]!);
        expect(response.status).toBe(200);
        if (finish === "group-met-mixed-locate") {
          expect(await response.json()).toMatchObject({ outcome: "handled", replies: [] });
          expect(calls.slice(before).some(call => call.to === phones[0])).toBe(false);
        }
        expect(await currentMeetup()).toMatchObject({ closed: false, met: false, pendingDigest: [] });
        const notices = calls.slice(before).filter(call => call.to !== phones[0]);
        expect(notices.map(notice => notice.to).sort()).toEqual(phones.slice(1));
        expect(notices.every(notice => /looking for/i.test(notice.text) && !/Ben|Dee|Diaz|Park/.test(notice.text))).toBe(true);
        const savedRelay = await sql`select body from network.messages where app_id=${app.id} and opportunity_id=${oppId}
          and direction='outbound' and type='relay' and body like '%is looking for%'`;
        expect(savedRelay).toHaveLength(phones.length - 1);
        return;
      }
      if (finish === "group-met-reciprocal") {
        for (const [index, phone] of phones.entries()) {
          expect((await turnAt(`synthetic-group-arrived-${index}`, "I'm here.", phone)).status).toBe(200);
        }
        expect(await currentMeetup()).toMatchObject({ closed: false, met: false, arrivedIds: ids });
      }
      const report = finish === "group-met-roster" ? "Found everyone."
        : finish === "group-met-reciprocal" ? "Found each other."
          : "I'm with Ben now.";
      expect((await turnAt("synthetic-met", report, phones[0]!)).status).toBe(200);
      if (finish === "group-met-reciprocal") {
        const stillLooking = await currentMeetup();
        expect(stillLooking).toMatchObject({ closed: false, met: false, arrivedIds: ids });
        expect(stillLooking.pendingDigest).toHaveLength(ids.length);
        expect((await turnAt("synthetic-whole-roster-met", "We all found each other.", phones[0]!)).status).toBe(200);
        expect(await currentMeetup()).toMatchObject({ closed: true, met: true, pendingDigest: [] });
        return;
      }
      if (finish !== "group-met-partial") {
        expect(await currentMeetup()).toMatchObject({ closed: true, met: true });
        return;
      }

      const before = calls.length;
      expect((await turnAt("synthetic-third-arrival", "I'm here by the entrance.", phones[2]!)).status).toBe(200);
      clock.set(clock.now() + 76_000);
      await rt.tick();
      const cues = calls.slice(before).filter(call => call.to !== phones[2] && call.text.includes("entrance"));
      expect(await currentMeetup()).toMatchObject({ met: false, closed: false, arrivedIds: [ids[2]] });
      expect(cues.map(cue => cue.to).sort()).toEqual([phones[0], phones[1], phones[3]]);
      return;
    }

    if (finish === "eta-context") {
      await receiveLastBooking();
      await rt.unitOfWork(net => net.importState({ ...net.exportState(), meetups: state.meetups }));
      const mark = calls.length;
      const response = await turnAt("synthetic-mixed-arrival-eta", "I worked for 120 minutes. On my way, 10 minutes away.", phones[0]!);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ outcome: "handled" });
      const saved = (await rt.pg.load())?.meetups?.meetups.find(meetup => meetup.meetupId === oppId);
      expect(saved?.updates).toMatchObject([{ memberId: from, state: "en_route", etaMinutes: 10 }]);
      const expected = "Ana is on the way (about 10 min out).";
      await rt.deliver();
      expect(calls.slice(mark)).toMatchObject([{ to: phones[1], text: expected }]);
      expect(await sql`select outbound.body,outbound.status from platform.outbound outbound
        join network.messages message on message.app_id=outbound.app_id and message.id=outbound.id
        where message.app_id=${app.id} and message.member_id=${ids[1]!} and message.opportunity_id=${oppId} and message.type='relay'`)
        .toEqual([{ body: expected, status: "sent" }]);
      return;
    }

    expect((await reportAt("synthetic-late-missing-receipt")).status).toBe(200);
    expect((await rt.pg.load())!.opps[0]?.lateArrivalReported).toBeUndefined();
    expect(sentNotices()).toEqual([]);
    if (finish.startsWith("onsite-")) {
      if (finish !== "onsite-panic-unreceipted") await receiveLastBooking();
      await rt.unitOfWork(net => {
        net.importState({ ...net.exportState(), meetups: state.meetups });
      });
      if (finish === "onsite-looking") {
        clock.set(meetingAt - 20 * MINUTE);
        for (const [index, phone] of phones.entries()) {
          const engagement = await turnAt(`synthetic-looking-engaged-${index}`, "Thanks!", phone);
          expect(engagement.status).toBe(200);
          await engagement.body?.cancel();
        }
        const messages = [
          "I can’t find you. I'm near the front entrance.",
          "I can't find you. I'm by the counter.",
          "I can't find you. I'm outside by the window.",
          "I can't find you. I'm near the lobby.",
        ];
        const lookForGroup = async (index: number, text: string) => {
          const firstCall = calls.length;
          const reply = await turnAt(`synthetic-looking-${index}`, text, phones[0]!);
          expect(reply.status).toBe(200);
          const body: { outcome: string; replies: string[] } = await reply.json();
          await rt.deliver();
          const notices = calls.slice(firstCall).filter(call => call.text.includes("is looking for you"));
          return { outcome: body.outcome, replies: body.replies, notices };
        };
        const receipts = [];
        for (const [index, text] of messages.entries()) {
          clock.set(meetingAt + (-20 + 11 * index) * MINUTE);
          receipts.push(await lookForGroup(index, text));
        }
        expect(receipts[0]?.notices.map(call => call.to).sort()).toEqual(phones.slice(1).sort());
        expect(receipts[0]?.replies).toEqual([copy.arrivalUpdateQueued]);
        const refused = receipts.at(-1)!;
        expect(refused.outcome).toBe("handled");
        expect(refused.notices).toEqual([]);
        expect(refused.replies).toEqual([]);
        expect(await sql`select id from network.messages where app_id=${app.id} and opportunity_id=${oppId}
          and direction='outbound' and type='relay' and body like '%near the lobby%'`).toEqual([]);

        clock.set(meetingAt + 24 * MINUTE);
        const peerEngaged = await turnAt("synthetic-looking-one-peer-engaged", "Thanks!", phones[1]!);
        expect(peerEngaged.status).toBe(200);
        await peerEngaged.body?.cancel();
        const mixed = await lookForGroup(messages.length, "I can't find you. I'm by the bench.");
        expect({ outcome: mixed.outcome, replies: mixed.replies, recipients: mixed.notices.map(call => call.to) }).toEqual({
          outcome: "handled", replies: [copy.arrivalUpdateQueued], recipients: [phones[1]],
        });
        return;
      }
      if (finish === "onsite-digest-pre-brief") {
        clock.set(meetingAt - 50 * MINUTE);
        for (const [index, phone] of phones.entries()) {
          const engagement = await turnAt(`synthetic-early-digest-engaged-${index}`, "Thanks!", phone);
          expect(engagement.status).toBe(200);
          await engagement.body?.cancel();
        }
        const mark = calls.length;
        const digests = () => calls.slice(mark).filter(call => call.text.startsWith("Arrival update:"))
          .map(({ to, text }) => ({ to, text })).sort((a, b) => a.to.localeCompare(b.to));
        const first = await turnAt("synthetic-early-digest-first", "Traffic is bad.", phones[0]!);
        expect(first.status).toBe(200);
        const firstReply = await first.json();
        clock.advance(75_000);
        const second = await turnAt("synthetic-early-digest-second", "My bus is stuck.", phones[1]!);
        expect(second.status).toBe(200);
        const secondReply = await second.json();

        clock.set(meetingAt - 30 * MINUTE - 1);
        await rt.tick();
        expect(digests()).toEqual([]);

        clock.advance(1);
        await rt.tick();
        const expectedDigests = [
          { to: phones[0], text: "Arrival update: Ben is running a few min late." },
          { to: phones[1], text: "Arrival update: Ana is running a few min late." },
          { to: phones[2], text: "Arrival update: Ana is running a few min late. Ben is running a few min late." },
        ];
        expect(digests()).toEqual(expectedDigests);
        clock.advance(75_000);
        await rt.tick();
        expect(digests()).toEqual(expectedDigests);
        for (const reply of [firstReply, secondReply]) {
          expect(reply).toMatchObject({ outcome: "handled", replies: [copy.arrivalUpdateQueued] });
        }
        return;
      }
      if (finish.startsWith("onsite-digest")) {
        const start = meetingAt - 20 * MINUTE;
        clock.set(start);
        for (const [index, phone] of phones.entries()) {
          const engagement = await turnAt(`synthetic-digest-engaged-${index}`, "Thanks!", phone);
          expect(engagement.status).toBe(200);
          await engagement.body?.cancel();
        }
        await sql`update network.members set prefs=prefs || ${{ quietHours: [0, 23] }}::jsonb
          where app_id=${app.id} and id in ${sql(recipients)}`;
        const mark = calls.length;
        const digests = () => calls.slice(mark).filter(call => call.text.startsWith("Arrival update:"));
        const cues = ["near the front entrance", "by the counter", "by the window", "near the lobby", "by the fountain"];
        const replies = [];
        for (const [index, cue] of cues.entries()) {
          clock.set(start + 75_000 * index);
          const reply = await turnAt(`synthetic-digest-cue-${index}`, `I'm here ${cue}.`, phones[0]!);
          expect(reply.status).toBe(200);
          const body: { outcome: string; replies: string[] } = await reply.json();
          expect(body.outcome).toBe("handled");
          replies.push(body.replies);
        }
        expect(digests()).toEqual([]);
        if (finish === "onsite-digest-ack") {
          expect(replies[0]).toEqual([copy.arrivalUpdateQueued]);
          expect(replies.slice(1).flat()).toEqual([]);
          return;
        }

        const pending = await rt.pg.load();
        await sql`update network.members set prefs=prefs || ${{ quietHours: [0, 0] }}::jsonb
          where app_id=${app.id} and id in ${sql(recipients)}`;
        clock.advance(75_000);
        await rt.tick();
        const cueCounts = () => phones.slice(1).map(phone =>
          cues.map(cue => digests().filter(call => call.to === phone && call.text.includes(cue)).length));
        const allOnce = recipients.map(() => cues.map(() => 1));
        expect(cueCounts()).toEqual(allOnce);
        clock.advance(75_000);
        await rt.tick();
        expect(cueCounts()).toEqual(allOnce);

        const meetup = pending?.meetups?.meetups.find(item => item.meetupId === oppId);
        expect(meetup?.pendingDigest).toEqual([]);
        expect(meetup?.heldDigest).toEqual(recipients.map(memberId => ({ memberId, updates: expect.arrayContaining(
          cues.map(spotLandmark => expect.objectContaining({ memberId: from, spotLandmark })),
        ) })));
        expect(pending?.deferred.filter(message => message.body.startsWith("Arrival update:") && message.meta.proposalId === oppId)).toEqual([]);
        return;
      }
      const onset = meetingAt + 35 * MINUTE;
      clock.set(finish === "onsite-stale" ? meetingAt + 46 * MINUTE : onset);
      if ("firstPerson" in scenario && scenario.firstPerson) {
        const { text, arrived } = scenario.firstPerson;
        const before = calls.length;
        const report = () => turnAt("synthetic-first-person-cue", text, phones[1]!);
        expect((await report()).status).toBe(200);
        await rt.deliver();
        expect((await report()).status).toBe(200);
        const meetup = (await rt.pg.load())!.meetups?.meetups.find(entry => entry.meetupId === oppId);
        const checkedIn = arrived ? [ids[1]] : [];
        expect(meetup).toMatchObject({
          arrivedIds: checkedIn,
          checkedInIds: checkedIn,
          met: false,
          closed: false,
          updates: arrived ? [expect.objectContaining({ memberId: ids[1], state: "arrived" })] : [],
        });
        expect(meetup?.firstArrivedAtMs).toBe(arrived ? onset : undefined);
        expect(calls.slice(before).filter(call => call.to === phones[0]).map(call => call.text))
          .toEqual(arrived ? [expect.stringContaining("just arrived")] : []);
        return;
      }
      if (finish !== "onsite-stale") {
        expect((await reportAt("synthetic-out-of-late-window")).status).toBe(200);
        expect((await rt.pg.load())?.opps[0]?.lateArrivalReported).toBeUndefined();
        const beforeArrival = calls.length;
        expect((await turnAt("synthetic-current-arrival", "I'm here.", phones[1]!)).status).toBe(200);
        await rt.deliver();
        expect(calls.slice(beforeArrival)).toEqual([expect.objectContaining({ to: phones[0] })]);
        expect(await sql`select id from network.messages where app_id=${app.id} and member_id=${from}
          and opportunity_id=${oppId} and direction='outbound' and type='relay'`).toHaveLength(1);
      }
      const beforeDanger = calls.length;
      const danger = await turnAt("synthetic-on-site-danger", "I am in immediate danger.", phones[0]!, onset);
      expect(danger.status).toBe(200);
      expect(await danger.json()).toMatchObject({ outcome: "handled", replies: [copy.immediateDanger] });
      const saved = await rt.pg.load();
      if (finish === "onsite-stale") {
        expect(saved?.relay?.panics).toBeUndefined();
        expect(saved?.opps[0]?.stage).toBe("scheduled");
      } else {
        expect(saved?.relay?.panics).toEqual([expect.objectContaining({ memberId: from, matchId: oppId })]);
        expect(saved?.opps[0]).toMatchObject({ stage: "closed", closedReason: "panic_exit" });
        expect((await turnAt("synthetic-current-arrival-after-danger", "I'm here.", phones[0]!)).status).toBe(200);
      }
      expect(calls.slice(beforeDanger)).toEqual([]);
      return;
    }
    const lastBooking = await receiveLastBooking();
    const otherBookingId = "other-fixture-booking";
    if (finish === "panic") {
      const overdue = await turnAt("synthetic-out-of-window-danger", "I am in immediate danger.", phones[1]!, meetingAt - HOUR - 1);
      expect(overdue.status).toBe(200);
      expect(await overdue.json()).toMatchObject({ outcome: "handled", replies: [copy.immediateDanger] });
      expect((await rt.pg.load())?.relay?.panics).toBeUndefined();

      const notices = await rt.unitOfWork(net => {
        const snapshot = net.exportState();
        snapshot.opps.push({ ...opp, id: otherBookingId });
        net.importState(snapshot);
        return ids.map((_, index) => bookingNotice(index, otherBookingId));
      });
      for (const id of notices) expect(await adapter.queue.statusOf(id)).toBe("sent");
      const ambiguous = await turnAt("synthetic-ambiguous-danger", "Please call 911.", phones[1]!);
      expect(ambiguous.status).toBe(200);
      expect(await ambiguous.json()).toMatchObject({ outcome: "handled" });
      const unbound = await rt.pg.load();
      expect(unbound?.relay?.panics).toBeUndefined();
      expect(unbound?.opps.map(o => o.stage)).toEqual(["scheduled", "scheduled"]);
      await rt.unitOfWork(net => {
        const snapshot = net.exportState();
        const other = snapshot.opps.find(o => o.id === otherBookingId);
        if (!other) throw new Error("Expected the second control booking");
        other.meetingAt = meetingAt + 2 * HOUR;
        net.importState(snapshot);
      });
    }
    await adapter.queue.setLineSafety("review");
    expect((await reportAt("synthetic-group-late-old-receive-time", clock.now() - 1)).status).toBe(200);
    expect((await rt.pg.load())!.opps[0]?.lateArrivalReported).toBeUndefined();
    const response = await reportAt("synthetic-group-late-arrival");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ outcome: "handled", replies: ["I’ll pass along a short update where I can."] });

    const current = (to: string) => lateArrivalDeliveryId({ app: app.id, oppId, meetingAt, revision: 0, from, to });
    const queued = await sql`select id,member_id,body from platform.outbound where id in ${sql(recipients.map(current))} order by member_id`;
    expect(queued).toEqual([...recipients].sort().map(to => ({ id: current(to), member_id: to, body: notice })));
    expect(sentNotices()).toEqual([]);
    const cutoff = meetingAt + 30 * MINUTE;
    const lastRecipient = current(recipients.at(-1)!);
    if (finish === "migrated") {
      const to = recipients[0]!;
      const legacy = `group-late:friends:${encodeURIComponent(oppId)}:${meetingAt}:0:${encodeURIComponent(from)}:${encodeURIComponent(to)}`;
      const fingerprint = createHash("sha256").update(JSON.stringify([
        phones[1], notice, [], "transactional", "friends", to, oppId, "America/New_York",
      ])).digest("hex");
      await sql.begin(async tx => {
        await tx`update network.messages set id=${legacy} where id=${lastRecipient}`;
        await tx`update platform.outbound set id=${legacy}, fingerprint=${fingerprint} where id=${lastRecipient}`;
      });
      expect((await rt.pg.load())!.opps[0]?.lateArrivalReported).toEqual({ [from]: 0 });
      const repeated = await reportAt("synthetic-group-late-after-migration");
      expect(repeated.status).toBe(200);
      expect(await repeated.json()).toMatchObject({ outcome: "handled", replies: [] });
      await sql`update platform.outbound set next_attempt_at=${new Date(clock.now())} where id=${legacy}`;
      await adapter.queue.setLineSafety(undefined);
      await rt.deliver();
      await rt.deliver();
      expect(await adapter.queue.statusOf(legacy)).toBe("sent");
      expect(await adapter.queue.statusOf(lastRecipient)).toBeUndefined();
      expect(calls.filter(call => call.text === notice).map(call => [call.to, call.idempotencyKey]))
        .toEqual([[phones[1], `tn:${legacy}`]]);
      return;
    }
    if (finish === "panic") {
      const peerNotices = () => calls.filter(call => call.to === phones[1]);
      const before = peerNotices();
      const danger = () => turnAt("synthetic-arrival-danger", "I am in immediate danger.", phones[0]!);
      expect(await (await danger()).json()).toMatchObject({ outcome: "handled", replies: [copy.immediateDanger] });
      await sql`update platform.outbound set next_attempt_at=${new Date(clock.now())} where id=${lastRecipient}`;
      await adapter.queue.setLineSafety(undefined);
      await rt.deliver();
      expect(await adapter.queue.statusOf(lastRecipient)).toBe("expired");
      expect(sentNotices()).toEqual([]);
      expect(await (await danger()).json()).toMatchObject({ outcome: "handled", replies: [copy.immediateDanger] });
      const saved = await rt.pg.load();
      if (!saved) throw new Error("Expected the persisted safety state");
      expect(saved.relay?.panics).toEqual([expect.objectContaining({ memberId: from, matchId: oppId })]);
      expect(saved.opps.find(o => o.id === oppId)).toMatchObject({ stage: "closed", closedReason: "panic_exit" });
      expect(saved.opps.find(o => o.id === otherBookingId)).toMatchObject({ stage: "scheduled", meetingAt: meetingAt + 2 * HOUR });
      const urgent = safetyInfo({ now: clock.now(), cases: saved.cases, members: [], opps: [], watch: [], hold: [], canAct: true }).cases;
      expect(urgent).toEqual([expect.objectContaining({
        memberId: from, status: "open", urgent: true, dueAt: clock.now() + HOUR,
        events: [expect.objectContaining({ kind: "panic_exit", points: 0 })],
      })]);
      expect(saved.reports).toEqual([]);
      expect((await turnAt("synthetic-arrival-after-danger", "I'm running late.", phones[1]!)).status).toBe(200);
      const fromPeer = lateArrivalDeliveryId({ app: app.id, oppId, meetingAt, revision: 0, from: recipients[0]!, to: from });
      expect(await adapter.queue.statusOf(fromPeer)).toBeUndefined();
      expect(sentNotices()).toEqual([]);
      expect(peerNotices()).toEqual(before);
      return;
    }
    for (const recipient of recipients.slice(0, -1)) {
      await sql`update platform.outbound set next_attempt_at=${new Date(clock.now())} where id=${current(recipient)}`;
    }
    await sql`update platform.outbound set next_attempt_at=${new Date(finish === "sent" ? clock.now() : cutoff)} where id=${lastRecipient}`;
    await adapter.queue.setLineSafety(undefined);
    await rt.deliver();
    if (finish === "sent") {
      expect(await adapter.queue.statusOf(lastRecipient)).toBe("sent");
      expect(sentNotices()).toEqual(phones.slice(1));
      return;
    }
    const firstRecipients = phones.slice(1, -1);
    expect(sentNotices()).toEqual(firstRecipients);

    if (finish === "receipt") {
      expect(await adapter.status({ kind: "status", channel: "blooio", providerMessageId: `sim:tn:${lastBooking}`,
        status: "failed", at: clock.now() })).toMatchObject({ id: lastBooking, status: "failed" });
      await sql`update platform.outbound set next_attempt_at=${new Date(clock.now())} where id=${lastRecipient}`;
    } else {
      clock.set(cutoff);
    }
    await rt.deliver();
    expect(await adapter.queue.statusOf(lastRecipient)).toBe("suppressed_ineligible");
    expect(sentNotices()).toEqual(firstRecipients);
  } finally {
    await signedServer?.stop(true);
    await service.close();
    await sql.close();
    await dropDb(url);
  }
});

async function tickUntil(world: Mini, at: number) {
  while (world.clock.now() < at) {
    world.clock.advance(MINUTE);
    await world.net.tick(world.clock.now());
  }
}

const digestsTo = (world: Mini, from: number, id: string) =>
  world.sent.slice(from).filter(message => message.to === id && message.body.startsWith("Arrival update:"));

async function fourAfterReminder() {
  const booking = await booked(["a", "b", "c", "d"]);
  booking.world.clock.set(booking.meetingAt - 70 * MINUTE);
  await booking.world.net.tick(booking.world.clock.now());
  booking.world.clock.set(booking.meetingAt - 12 * MINUTE);
  return booking;
}

test("a group arrival digest refused by the conversation streak cap reaches the recipient after they reply", async () => {
  const { world, meetingAt } = await fourAfterReminder();
  const mark = world.mark();
  await world.say("b", "I'm here");
  world.clock.set(meetingAt - 11 * MINUTE);
  await world.say("d", "I can't make it anymore");
  await tickUntil(world, meetingAt - 10 * MINUTE);
  expect(digestsTo(world, mark, "a")).toHaveLength(0);

  await world.say("a", "ok thanks");
  await tickUntil(world, meetingAt - 8 * MINUTE);
  const toA = digestsTo(world, mark, "a");
  expect(toA).toHaveLength(1);
  expect(toA[0]!.body).toContain("Ben");
  await tickUntil(world, meetingAt - 5 * MINUTE);
  expect(digestsTo(world, mark, "a")).toHaveLength(1);
});

test("a saved quiet-hours digest remains pending under the recipient's pacing cap", async () => {
  const { world, oppId, meetingAt } = await booked();
  world.clock.set(meetingAt - 10 * MINUTE);
  const saved = world.net.exportState();
  const meetup = saved.meetups?.meetups.find(item => item.meetupId === oppId);
  const recipient = saved.members.find(member => member.id === "b");
  if (!meetup || !recipient) throw new Error("Expected a persisted group booking and recipient");
  recipient.outbound = 4;
  const body = "Arrival update: Ana just arrived (near the front entrance).";
  saved.deferred.push({ memberId: "b", body, kind: "relay", timing: "logistics", meta: { type: "relay", proposalId: oppId },
    o: { about: ["a", "c"], hook: { t: "arrival_relay", oppId, venueId: meetup.activeVenueId } } });
  world.net.importState(saved);
  const mark = world.mark();
  await world.net.tick(world.clock.now());
  expect(digestsTo(world, mark, "b")).toEqual([]);
  expect(world.net.exportState().deferred.filter(message => message.body === body)).toHaveLength(1);

  await world.say("b", "Thanks!");
  world.clock.advance(75_000);
  await world.net.tick(world.clock.now());
  expect(digestsTo(world, mark, "b").map(message => message.body)).toEqual([body]);
  expect(world.net.exportState().deferred.filter(message => message.body === body)).toEqual([]);
});

test("the sender is not told the group was updated when the streak cap refused the digest", async () => {
  const { world, meetingAt } = await fourAfterReminder();
  await world.say("b", "I'm here");
  await tickUntil(world, meetingAt - 10 * MINUTE);
  world.clock.set(meetingAt - 8 * MINUTE);
  const mark = world.mark();
  await world.say("c", "just arrived");
  const acks = world.sent.slice(mark).filter(message => message.to === "c").map(message => message.body);
  expect(acks).not.toContain("Got it — I've updated the group.");
  expect(acks).toContain(copy.arrivalUpdateQueued);
  expect(digestsTo(world, mark, "b")).toHaveLength(1);
  expect(digestsTo(world, mark, "a")).toHaveLength(0);
});
