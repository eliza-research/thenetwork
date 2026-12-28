import {expect,test} from "vitest";
import {randomUUID} from "node:crypto";
import { publicAppId, MINUTE, DAY, HOUR } from "@thenetwork/core";
import {TURN_PATH} from "../../core/src/svc/contract.ts";
import {sql,service,clock,signed,turn,open,post,enrollRelayMember,swapMatchTemplate,useRelayFixture} from "./relay-fixture.ts";

useRelayFixture();

let ageEstimatePair = 0;
test.each([
  { label: "first-person near adult birthday on TURN", body: "I'm turning 18 next month", minor: true, incomingAge: 17 },
  { label: "first-person mid-teen birthday on TURN", body: "I'm turning 16 next month", minor: true, incomingAge: 15 },
  { label: "first-person school year on TURN", body: "I'm in seventh grade", minor: true, incomingAge: 13 },
  { label: "adult teacher role", body: "I'm in 12th grade, as a teacher.", minor: false },
  { label: "decimal measurement", body: "I'm turning 16.5 degrees", minor: false },
  { label: "grouped measurement", body: "I'm almost 15,000 feet away", minor: false },
  { label: "measurement beside genuine youth estimate", body: "I'm turning 16.5 degrees, but I'm almost 18.", minor: true, incomingAge: 17 },
  { label: "grade followed by teacher attribution", body: "I'm in seventh grade, as a teacher told me.", minor: true, incomingAge: 13 },
  { label: "near birthday tomorrow on TURN", body: "I turn 18 tomorrow", minor: true, incomingAge: 17 },
  { label: "near birthday tomorrow will-be on TURN", body: "I'll be 18 tomorrow", minor: true, incomingAge: 17 },
  { label: "near birthday tonight will-be on TURN", body: "I'll be 18 tonight", minor: true, incomingAge: 17 },
  { label: "short birthday tomorrow", body: "18 tomorrow", minor: true },
  { label: "short birthday tonight", body: "18 tonight", minor: true },
  { label: "quoted birthday tomorrow", body: 'She said "I turn 18 tomorrow".', minor: false },
  { label: "hypothetical birthday tomorrow", body: "What if I turn 18 tomorrow?", minor: false },
  { label: "short birthday today", body: "turning 18 today", minor: true },
  { label: "short birthday this month", body: "turning 18 this month", minor: true },
  { label: "measurement in miles", body: "I'm almost 150 miles away.", minor: false },
  { label: "turn in degrees", body: "I'm turning 165 degrees clockwise.", minor: false },
  { label: "quoted birthday", body: 'She said "I\'m turning 16 next month".', minor: false },
  { label: "unfinished reported birthday", body: "She said “I'm turning 16 next month", minor: false },
  { label: "indirect grade", body: "My cousin said I am in seventh grade.", minor: false },
  { label: "quoted grade", body: "She said ‘I'm in seventh grade’.", minor: false },
  { label: "adult school role", body: "I'm in 12th grade as a teacher.", minor: false },
  { label: "distant birthday", body: "I'm turning 16 in two years.", minor: false },
  { label: "hypothetical birthday", body: "What if I'm turning 16 next month?", minor: false },
  { label: "short almost age", body: "almost 16", minor: true },
  { label: "short turning age", body: "turning 16 next month", minor: true },
  { label: "short birthday", body: "16 next month", minor: true },
  { label: "own birthday quotation", body: "I said “I'm turning 16 next month”", minor: true },
  { label: "own grade quotation", body: "I said ‘I'm in seventh grade’", minor: true },
  { label: "own grade quotation with teacher attribution", body: "I said ‘I'm in seventh grade, as a teacher told me.’", minor: true },
  { label: "own grade quotation with qualified teacher role", body: "I said ‘I'm in 12th grade, as a teacher at the school.’", minor: false },
  { label: "another speaker quotes a grade with teacher attribution", body: "She said ‘I'm in seventh grade, as a teacher told me.’", minor: false },
  { label: "unfinished casual birthday", body: "“I'm turning 16 next month", minor: true },
  { label: "short under-13 birthday today", body: "turning 12 today", minor: true },
  { label: "elementary grade on relay", body: "I'm in 5th grade", minor: true },
  { label: "spelled grader on relay", body: "I'm a tenth grader", minor: true },
  { label: "middle school student on relay", body: "I'm a middle school student", minor: true },
  { label: "first-person birth year on TURN", body: "I was born in 2011", minor: true, incomingAge: 14 },
  { label: "short birth year on relay", body: "born 2011", minor: true, relayedAge: 14 },
  { label: "birth year of another person", body: "my son was born in 2011.", minor: false },
  { label: "clock time control", body: "almost 12", minor: false },
  { label: "quoted spelled grader", body: 'She said "I\'m a tenth grader".', minor: false },
  { label: "adult elementary teacher", body: "I'm in 5th grade as a teacher.", minor: false },
])("signed TURN and relay classify age at their own boundary: $label", async ({ label, body, minor, incomingAge, relayedAge }) => {
  if (new Date(clock.now()).getUTCHours() < 14) {
    clock.set(Math.floor(clock.now() / DAY) * DAY + 14 * HOUR);
  }
  const id = "relay-age-estimate-" + randomUUID();
  const pair = ++ageEstimatePair;
  const senderPhone = "+1917555" + (2000 + 2 * pair);
  const recipientPhone = "+1917555" + (2001 + 2 * pair);
  await enrollRelayMember(senderPhone, "Ari, 29", id + "-ari");
  await enrollRelayMember(recipientPhone, "Bo, 29", id + "-bo");
  const sender = await open(senderPhone, id + "-ari-open"), recipient = await open(recipientPhone, id + "-bo-open");
  await service.runtimeFor("friendship")!.unitOfWork(net => {
    const state = net.exportState();
    const now = clock.now();
    state.opps.push({ ...swapMatchTemplate!, id, createdAt: now, meetingAt: now + DAY, deadline: now + DAY,
      participants: [sender, recipient], status: [[sender, "yes"], [recipient, "yes"]], contacted: [sender, recipient] });
    net.importState(state);
  });
  const before = (await service.accounts.personFor(senderPhone))?.lowestAge;
  expect(before).toBe(29);

  const text = "tell Bo " + body, messageId = id + "-text";
  if (incomingAge !== undefined) {
    clock.advance(MINUTE);
    const response = await signed(TURN_PATH, messageId, JSON.stringify(turn(senderPhone, messageId, text)));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ outcome: "handled" });
    expect((await service.accounts.personFor(senderPhone))?.lowestAge).toBe(incomingAge);
    expect(await service.runtimeFor("friendship")!.unitOfWork(net =>
      net.exportState().opps.find(opp => opp.id === id)?.stage)).toBe("closed");
    expect((await post({ channel: "blooio", messageId, app: publicAppId("friendship"), memberId: sender, itemId: null, text })).status).toBe(403);
    clock.advance(MINUTE);
    const followupId = id + "-minor-followup";
    const followup = await signed(TURN_PATH, followupId, JSON.stringify(turn(senderPhone, followupId, "tell Bo the coffee shop is open.")));
    expect(await followup.json()).toMatchObject({ outcome: "handled" });
    expect(await sql`select id from network.messages
      where app_id='friendship' and direction='outbound' and member_id=${recipient} and opportunity_id=${id} and type='relay'`).toHaveLength(0);
    return;
  }
  expect(await open(senderPhone, messageId, text)).toBe(sender);
  expect((await service.accounts.personFor(senderPhone))?.lowestAge).toBe(before);
  const response = await post({ channel: "blooio", messageId, app: publicAppId("friendship"), memberId: sender, itemId: null, text });
  expect(response.status).toBe(200);
  const decision = minor ? "block" : "pass";
  expect(await response.json()).toMatchObject({ decision, delivered: false });
  const records = await sql`select decision, age_signal from network.relay_records
    where app_id='friendship' and opportunity_id=${id} and from_member=${sender}`;
  expect([...records]).toEqual([{ decision, age_signal: minor }]);
  const sent = await sql`select body from network.messages
    where app_id='friendship' and direction='outbound' and member_id=${recipient} and opportunity_id=${id} and type='relay'`;
  expect(sent).toHaveLength(minor ? 0 : 1);
  expect((await service.accounts.personFor(senderPhone))?.lowestAge).toBe(relayedAge ?? before);
  const after = await service.runtimeFor("friendship")!.unitOfWork(net => net.exportState());
  expect(after.opps.find(opp => opp.id === id)?.stage).toBe(minor ? "closed" : "scheduled");
  expect(!!after.members.find(member => member.id === sender)?.minorSignal).toBe(minor);
  if (label === "short turning age") {
    const messageId = id + "-followup", text = "tell Bo the coffee shop is open.";
    clock.advance(MINUTE);
    const turned = await signed(TURN_PATH, messageId, JSON.stringify(turn(senderPhone, messageId, text)));
    expect(await turned.json()).toMatchObject({ outcome: "handled", memberId: sender });
    expect((await post({ channel: "blooio", messageId, app: publicAppId("friendship"), memberId: sender, itemId: null, text })).status).toBe(403);
    expect(await sql`select id from network.messages
      where app_id='friendship' and direction='outbound' and member_id=${recipient} and opportunity_id=${id} and type='relay'`).toHaveLength(0);
  }
}, 60_000);
