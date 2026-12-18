import { findExecutable } from "../../core/src/runtime/process.ts";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { existsSync } from "node:fs";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { publicAppId, DAY, MINUTE, SimClock } from "@thenetwork/core";
import { TURN_PATH, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { OutboundQueue, recipientWindowHasher } from "../../blooio/src/outbound-queue.ts";
import { cloneTestDb, DEV_PG_PORT, devPgUp } from "../../db/dev-pg.ts";
import { APPS } from "../../platform/src/apps.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { feedbackOf } from "../src/classify.ts";
import { meetingFeedbackKey } from "../src/network.ts";
import { Mini, START } from "./mini.ts";

const T = 300_000;
const pgAvailable = ["16", "17", "18"].some(v => existsSync(`/opt/homebrew/opt/postgresql@${v}/bin/pg_ctl`)) || !!findExecutable("pg_ctl");
const USER = process.env.USER ?? "postgres";
const DB = `network_feedback_attr_test_${process.pid}`;
const ADMIN_URL = `postgres://${USER}@localhost:${DEV_PG_PORT}/postgres`;
const URL_ = `postgres://${USER}@localhost:${DEV_PG_PORT}/${DB}`;
async function admin(q: string) { const sql = new SQL({ url: ADMIN_URL, max: 1 }); try { await sql.unsafe("set lock_timeout = '5s'"); await sql.unsafe(q); } finally { await sql.close(); } }

const RAE = "+12125550161", SAM = "+12125550162", CY = "+12125550189", DEE = "+12125550190", STRANGER = "+12125550191";
let sql: SQL;
let svc: NetworkService | undefined;

async function signedText(s: NetworkService, clock: SimClock, secret: string, from: string, messageId: string, text: string) {
  const turn: TurnRequest = { app: publicAppId("love"), channel: "blooio", from, messageId, text, transport: "imessage", receivedAt: clock.now(), to: null };
  const body = JSON.stringify(turn);
  const headers = await svcSign(secret, { id: messageId, path: TURN_PATH, method: "POST", body, nowS: Math.floor(clock.now() / 1000) });
  const res = await s.fetch(new Request(`http://127.0.0.1${TURN_PATH}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body }));
  expect(res.status).toBe(200);
  const response = await res.json() as TurnResponse;
  expect(response.outcome).toBe("handled");
  if (response.outcome !== "handled") throw new Error(`Expected direct advice, got ${response.outcome}`);
  return response.replies;
}

describe.skipIf(!pgAvailable)("feedback attribution to the exact connection", () => {
  beforeAll(async () => {
    await devPgUp();
  }, T);
  afterAll(async () => {
    await svc?.close();
    await sql?.close();
    await admin(`drop database if exists ${DB} with (force)`);
  }, T);

  async function setup(earlierName = "Cy", latestName = "Sam", strangerName?: string) {
    await svc?.close();
    await sql?.close();
    await cloneTestDb(DB, { skipUp: true });
    sql = new SQL({ url: URL_ });
    const clock = new SimClock(START + 7 * DAY);
    const secret = "synthetic-feedback-attribution-turn-signing-secret";
    const service = svc = new NetworkService({
      url: URL_, clock, log: () => {}, photoStorage: null, notify: false,
      env: { PLATFORM_ENV: "dev", CLEF_RATINGS: "off", SERVICE_TURN_SECRET: secret },
      networks: [{ id: "love:nyc", matchingEnabled: false }], adapter: () => new DryRunAdapter(() => {}),
    });
    await service.start();
    const names = strangerName ? ["Rae", latestName, earlierName, "Dee", strangerName] : ["Rae", latestName, earlierName, "Dee"];
    const phones = strangerName ? [RAE, SAM, CY, DEE, STRANGER] : [RAE, SAM, CY, DEE];
    const people = [];
    for (const [index, name] of names.entries()) {
      const result = await service.accounts.join(APPS.love, { e164: phones[index]!, personId: null }, {
        firstName: name, age: 30, consent: { sms: true, wording: APPS.love.consent.text },
      });
      if (!result.ok) throw new Error("Fixture member could not join");
      people.push({ id: result.membership.memberId, name, age: 30, area: "Greenpoint", interests: ["climbing"] });
    }
    const [rae, sam, cy, dee] = people.map(person => person.id) as [string, string, string, string];
    const world = new Mini(people, { plans: false, growth: false });
    await world.onboard(...people.map(person => person.id));
    const id = world.propose([rae, sam]);
    await world.answerProbes([rae, sam]);
    const seeded = world.net.exportState();
    const booked = seeded.opps.find(opp => opp.id === id)!;
    expect(booked.stage).toBe("scheduled");
    const latest = {
      ...booked, id: "latest-booked-date", stage: "done" as const, feedbackSent: true,
      createdAt: clock.now() - 6 * DAY, meetingAt: clock.now() - DAY, scheduleRevision: 2,
    };
    const earlier = {
      ...latest, id: "earlier-booked-date", participants: [rae, cy], contacted: [rae, cy],
      createdAt: clock.now() - 5 * DAY, meetingAt: clock.now() - 3 * DAY,
      status: [[rae, "yes"], [cy, "yes"]] as typeof latest.status,
    };
    const secondEarlier = {
      ...latest, id: "second-earlier-booked-date", participants: [rae, dee], contacted: [rae, dee],
      createdAt: clock.now() - 5 * DAY, meetingAt: clock.now() - 4 * DAY,
      status: [[rae, "yes"], [dee, "yes"]] as typeof latest.status,
    };
    for (const person of seeded.members) person.awaiting = undefined;
    const rt = service.runtimeFor("love")!;
    await rt.unitOfWork(net => net.importState({ ...net.exportState(), members: seeded.members, opps: [latest, earlier, secondEarlier] }));
    const queue = new OutboundQueue({ recipientWindowKey: recipientWindowHasher("synthetic-recipient-window"), sql, clock, app: "love", line: "+12125550160", checks: { live: () => false },
      provider: { kind: "sim", send: async () => { throw new Error("Fixture only records prompt receipts"); } } });
    const delivered = async (oppId: string, revision: number) => {
      const key = meetingFeedbackKey(oppId, rae, revision), prompt = "How did your date go?";
      await sql.begin(async tx => {
        await tx`insert into network.messages (app_id,id,member_id,direction,channel,body,type,status,opportunity_id,proactive,system,ts)
          values ('love',${key},${rae},'outbound','imessage',${prompt},'feedback_request','collected',${oppId},false,false,${new Date(clock.now())})`;
        await queue.recordCollected(tx, [{ id: key, memberId: rae, to: RAE, kind: "transactional", text: prompt }]);
        await queue.collectedReceipt(tx, [key], "accepted", clock.now());
      });
    };
    await delivered(earlier.id, earlier.scheduleRevision);
    await delivered(secondEarlier.id, secondEarlier.scheduleRevision);
    await delivered(latest.id, latest.scheduleRevision);
    clock.advance(MINUTE);
    const state = async () => (await rt.pg.load())!;
    return { service, clock, secret, rae, sam, cy, dee, latest, earlier, secondEarlier, state };
  }

  test("a feedback text naming the earlier connection is recorded for that connection only", async () => {
    const { service, clock, secret, rae, sam, cy, latest, earlier, state } = await setup();
    await signedText(service, clock, secret, RAE, "feedback-named-earlier", "Cy never showed up.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about])).toEqual([[earlier.id, cy]]);
    expect(after.opps.find(o => o.id === earlier.id)?.post?.[rae]).toMatchObject({ otherNoShow: true });
    expect(after.opps.find(o => o.id === latest.id)?.post).toBeUndefined();
    expect(after.feedback.some(f => f.about === sam)).toBe(false);
    await service.close(); svc = undefined;
  }, T);

  test("a positive feedback text naming the earlier connection is recorded for that connection only", async () => {
    const { service, clock, secret, sam, cy, latest, earlier, state } = await setup();
    await signedText(service, clock, secret, RAE, "feedback-named-positive", "Cy was great, we really clicked.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment])).toEqual([[earlier.id, cy, "positive"]]);
    expect(after.feedback.some(f => f.about === sam)).toBe(false);
    expect(after.opps.find(o => o.id === latest.id)?.post).toBeUndefined();
    await service.close(); svc = undefined;
  }, T);

  test("an absence statement about someone else supplies no absence evidence against the counterpart", async () => {
    const { service, clock, secret, rae, sam, latest, state } = await setup();
    await signedText(service, clock, secret, RAE, "feedback-driver-absence", "My driver never showed up.");
    const after = await state();
    expect(after.opps.find(o => o.id === latest.id)?.post?.[rae]).toMatchObject({ otherNoShow: false });
    expect(after.feedback.find(f => f.about === sam)?.sentiment).not.toBe("negative");
    await service.close(); svc = undefined;
  }, T);

  test("an unnamed feedback text still follows the latest booking", async () => {
    const { service, clock, secret, sam, latest, state } = await setup();
    await signedText(service, clock, secret, RAE, "feedback-unnamed", "It was great.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment])).toEqual([[latest.id, sam, "positive"]]);
    await service.close(); svc = undefined;
  }, T);

  test("a generic counterpart absence still records the counterpart no-show", async () => {
    const { service, clock, secret, rae, sam, latest, state } = await setup();
    await signedText(service, clock, secret, RAE, "feedback-generic-absence", "I went, but the other person never showed up.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment])).toEqual([[latest.id, sam, "negative"]]);
    expect(after.opps.find(o => o.id === latest.id)?.post?.[rae]).toMatchObject({ otherNoShow: true });
    await service.close(); svc = undefined;
  }, T);

  test("a lower-case common word does not reroute feedback to an earlier connection", async () => {
    const { service, clock, secret, sam, latest, state } = await setup("Will");
    await signedText(service, clock, secret, RAE, "feedback-will-lowercase", "It was great, will do it again.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment])).toEqual([[latest.id, sam, "positive"]]);
    await service.close(); svc = undefined;
  }, T);

  test("a capitalized common-word name still reroutes feedback to that connection", async () => {
    const { service, clock, secret, cy, earlier, state } = await setup("Will");
    await signedText(service, clock, secret, RAE, "feedback-will-named", "Will never showed up.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about])).toEqual([[earlier.id, cy]]);
    await service.close(); svc = undefined;
  }, T);

  test("a lower-case modal before never does not reroute feedback to an earlier connection", async () => {
    const { service, clock, secret, sam, latest, state } = await setup("Will");
    await signedText(service, clock, secret, RAE, "feedback-will-never-forget", "It was great, I will never forget it.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment])).toEqual([[latest.id, sam, "positive"]]);
    await service.close(); svc = undefined;
  }, T);

  test("a sentence-start modal before never does not reroute feedback to an earlier connection", async () => {
    const { service, clock, secret, sam, latest, state } = await setup("Will");
    await signedText(service, clock, secret, RAE, "feedback-will-never-forget-start", "It was great. Will never forget it.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment])).toEqual([[latest.id, sam, "positive"]]);
    await service.close(); svc = undefined;
  }, T);

  test("a lower-case season word after about does not reroute feedback to an earlier connection", async () => {
    const { service, clock, secret, sam, latest, state } = await setup("Summer");
    await signedText(service, clock, secret, RAE, "feedback-summer-plans", "It was great, we talked about summer plans.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment])).toEqual([[latest.id, sam, "positive"]]);
    await service.close(); svc = undefined;
  }, T);

  test("a lower-case common word after with does not reroute feedback to an earlier connection", async () => {
    const { service, clock, secret, sam, latest, state } = await setup("Grace");
    await signedText(service, clock, secret, RAE, "feedback-grace-with", "It was great, she moved with grace and we clicked.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment])).toEqual([[latest.id, sam, "positive"]]);
    await service.close(); svc = undefined;
  }, T);

  test("a sentence-start modal does not reroute feedback to an earlier connection", async () => {
    const { service, clock, secret, sam, latest, state } = await setup("Will");
    await signedText(service, clock, secret, RAE, "feedback-will-sentence-start", "It was great. Will see her again soon.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment])).toEqual([[latest.id, sam, "positive"]]);
    await service.close(); svc = undefined;
  }, T);

  test("a sentence-start hope does not reroute feedback to an earlier connection", async () => {
    const { service, clock, secret, sam, latest, state } = await setup("Hope");
    await signedText(service, clock, secret, RAE, "feedback-hope-sentence-start", "It was great. Hope to see her again.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment])).toEqual([[latest.id, sam, "positive"]]);
    await service.close(); svc = undefined;
  }, T);

  test("a common word after an article does not reroute feedback to an earlier connection", async () => {
    const { service, clock, secret, sam, latest, state } = await setup("Bill");
    await signedText(service, clock, secret, RAE, "feedback-bill-article", "It was great, the bill came and we split it.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment])).toEqual([[latest.id, sam, "positive"]]);
    await service.close(); svc = undefined;
  }, T);

  test("a common word after an article before showed does not reroute feedback to an earlier connection", async () => {
    const { service, clock, secret, sam, latest, state } = await setup("Art");
    await signedText(service, clock, secret, RAE, "feedback-art-article", "It was great, the art showed real talent and we clicked.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment])).toEqual([[latest.id, sam, "positive"]]);
    await service.close(); svc = undefined;
  }, T);

  test("a lower-case common word without an article does not reroute feedback to an earlier connection", async () => {
    const { service, clock, secret, sam, latest, state } = await setup("Bill");
    await signedText(service, clock, secret, RAE, "feedback-bill-no-article", "It was great, then bill came and we split it.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment])).toEqual([[latest.id, sam, "positive"]]);
    await service.close(); svc = undefined;
  }, T);

  test("a lower-case common word before showed does not reroute feedback to an earlier connection", async () => {
    const { service, clock, secret, sam, latest, state } = await setup("Art");
    await signedText(service, clock, secret, RAE, "feedback-art-no-article", "It was great, art showed up everywhere and we clicked.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment])).toEqual([[latest.id, sam, "positive"]]);
    await service.close(); svc = undefined;
  }, T);

  test("a sentence-start hope before a linking verb does not reroute feedback to an earlier connection", async () => {
    const { service, clock, secret, sam, latest, state } = await setup("Hope");
    await signedText(service, clock, secret, RAE, "feedback-hope-linking-high", "It was great. Hope is high for a second date.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment])).toEqual([[latest.id, sam, "positive"]]);
    await service.close(); svc = undefined;
  }, T);

  test("a sentence-start season word before almost does not reroute feedback to an earlier connection", async () => {
    const { service, clock, secret, sam, latest, state } = await setup("Summer");
    await signedText(service, clock, secret, RAE, "feedback-summer-linking-almost", "It was great. Summer is almost here, we clicked.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment])).toEqual([[latest.id, sam, "positive"]]);
    await service.close(); svc = undefined;
  }, T);

  test("a sentence-start season word before a linking verb does not reroute feedback to an earlier connection", async () => {
    const { service, clock, secret, sam, latest, state } = await setup("Summer");
    await signedText(service, clock, secret, RAE, "feedback-summer-linking", "It was great. Summer is the best time for picnics.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment])).toEqual([[latest.id, sam, "positive"]]);
    await service.close(); svc = undefined;
  }, T);

  test("a sentence-start hope before a linking verb and clause does not reroute feedback to an earlier connection", async () => {
    const { service, clock, secret, sam, latest, state } = await setup("Hope");
    await signedText(service, clock, secret, RAE, "feedback-hope-linking", "It was great. Hope is we meet again.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment])).toEqual([[latest.id, sam, "positive"]]);
    await service.close(); svc = undefined;
  }, T);

  test("a lower-case hope before is does not reroute feedback to an earlier connection", async () => {
    const { service, clock, secret, sam, latest, state } = await setup("Hope");
    await signedText(service, clock, secret, RAE, "feedback-hope-lowercase-is", "It was great, my hope is we meet again.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment])).toEqual([[latest.id, sam, "positive"]]);
    await service.close(); svc = undefined;
  }, T);

  test("a lower-case hope before and a capital word does not reroute feedback to an earlier connection", async () => {
    const { service, clock, secret, sam, latest, state } = await setup("Hope");
    await signedText(service, clock, secret, RAE, "feedback-hope-and-capital", "It was great, hope and Grace were there and we clicked.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment])).toEqual([[latest.id, sam, "positive"]]);
    await service.close(); svc = undefined;
  }, T);

  test("a common-word name does not reroute feedback on a word match alone", async () => {
    const { service, clock, secret, sam, latest, state } = await setup("Sunny");
    await signedText(service, clock, secret, RAE, "feedback-sunny-word", "Great time, sunny patio, we really clicked.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment])).toEqual([[latest.id, sam, "positive"]]);
    await service.close(); svc = undefined;
  }, T);

  test("feedback naming the latest and an earlier counterpart stays with the latest booking", async () => {
    const { service, clock, secret, sam, latest, state } = await setup();
    await signedText(service, clock, secret, RAE, "feedback-both-named", "Sam and Cy were great, we really clicked.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about])).toEqual([[latest.id, sam]]);
    await service.close(); svc = undefined;
  }, T);

  test("feedback naming two earlier counterparts stays with the latest booking", async () => {
    const { service, clock, secret, sam, latest, state } = await setup();
    await signedText(service, clock, secret, RAE, "feedback-two-earlier-named", "Cy and Dee were great, we really clicked.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about])).toEqual([[latest.id, sam]]);
    await service.close(); svc = undefined;
  }, T);

  test("an unrelated network member with a nickname does not suppress a no-show against the counterpart", async () => {
    const { service, clock, secret, rae, sam, latest, state } = await setup("Cy", "Robert", "Bob");
    await signedText(service, clock, secret, RAE, "feedback-nickname-stranger", "Bob never showed up.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment])).toEqual([[latest.id, sam, "negative"]]);
    expect(after.opps.find(o => o.id === latest.id)?.post?.[rae]).toMatchObject({ otherNoShow: true });
    await service.close(); svc = undefined;
  }, T);

  test("article-preceded and lowercase nouns matching an earlier name do not reroute feedback", async () => {
    for (const [earlierName, id, text] of [
      ["Bill", "feedback-the-bill", "The bill came and we split it, we really clicked."],
      ["Rain", "feedback-the-rain", "The rain didn't stop us, we really clicked."],
      ["Summer", "feedback-summer-possessive", "It was great, summer's almost over."],
    ] as const) {
      const { service, clock, secret, sam, latest, state } = await setup(earlierName);
      await signedText(service, clock, secret, RAE, id, text);
      const after = await state();
      expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment]), text).toEqual([[latest.id, sam, "positive"]]);
      await service.close(); svc = undefined;
    }
  }, T);

  test("feedback naming an earlier connection after dating is recorded for that connection only", async () => {
    const { service, clock, secret, sam, cy, latest, earlier, state } = await setup();
    await signedText(service, clock, secret, RAE, "feedback-dating-named", "Loved dating Cy, we really clicked.");
    const after = await state();
    expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment])).toEqual([[earlier.id, cy, "positive"]]);
    expect(after.feedback.some(f => f.about === sam)).toBe(false);
    expect(after.opps.find(o => o.id === latest.id)?.post).toBeUndefined();
    await service.close(); svc = undefined;
  }, T);

  test("feedback naming an earlier connection after dated or seeing is recorded for that connection only", async () => {
    for (const [id, text] of [
      ["feedback-dated-named", "Dated Cy last week, we really clicked."],
      ["feedback-seeing-named", "Loved seeing Cy, we really clicked."],
    ] as const) {
      const { service, clock, secret, cy, earlier, state } = await setup();
      await signedText(service, clock, secret, RAE, id, text);
      const after = await state();
      expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment]), text).toEqual([[earlier.id, cy, "positive"]]);
      await service.close(); svc = undefined;
    }
  }, T);

  test("a lower-case common word after dating does not reroute feedback to an earlier connection", async () => {
    for (const [earlierName, id, text] of [
      ["Will", "feedback-dating-will-lowercase", "It was great, dating will be fun again."],
      ["Summer", "feedback-dating-summer-lowercase", "It was great, dating summer is fun."],
    ] as const) {
      const { service, clock, secret, sam, latest, state } = await setup(earlierName);
      await signedText(service, clock, secret, RAE, id, text);
      const after = await state();
      expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment]), text).toEqual([[latest.id, sam, "positive"]]);
      await service.close(); svc = undefined;
    }
  }, T);

  test("a place after love does not reroute feedback to an earlier connection with that name", async () => {
    for (const [earlierName, id, text] of [
      ["Paris", "feedback-love-paris", "It was great, turns out we both love Paris."],
      ["Brooklyn", "feedback-love-brooklyn", "It was great, we both love Brooklyn."],
    ] as const) {
      const { service, clock, secret, sam, latest, state } = await setup(earlierName);
      await signedText(service, clock, secret, RAE, id, text);
      const after = await state();
      expect(after.feedback.map(f => [f.opportunityId, f.about, f.sentiment]), text).toEqual([[latest.id, sam, "positive"]]);
      await service.close(); svc = undefined;
    }
  }, T);
});

describe("feedbackOf absence subjects", () => {
  test("generic counterpart absence subjects keep the no-show", () => {
    const texts = [
      "The guy never showed up.",
      "The girl never showed up.",
      "My match never showed up.",
      "My partner never showed up.",
      "The person I was supposed to meet never showed up.",
      "Your match never showed up.",
      "I went, but the other person never showed up.",
      "My buddy never showed up.",
      "She literally never showed up.",
      "He totally never showed up.",
      "Honestly he never showed up.",
      "Sadly she couldn't make it.",
      "Unfortunately he did not make it.",
      "Samantha never showed up.",
      "Sam's friend never showed up.",
    ];
    for (const text of texts) {
      const f = feedbackOf(text, ["Sam", "Sam Lee"]);
      expect(f.otherNoShow, text).toBe(true);
      expect(f.sentiment, text).toBe("negative");
    }
  });

  test("a named different person supplies no absence evidence", () => {
    expect(feedbackOf("My driver never showed up.", ["Sam"]).otherNoShow).toBe(false);
    expect(feedbackOf("Cy never showed up.", ["Sam"], ["Cy"]).otherNoShow).toBe(false);
    expect(feedbackOf("Sam never showed up.", ["Sam"]).otherNoShow).toBe(true);
  });

  test("a short form or interjection keeps the counterpart no-show", () => {
    const rows: [string, string[]][] = [
      ["Sam never showed up.", ["Samantha", "Samantha Lee"]],
      ["Liz never showed up.", ["Elizabeth"]],
      ["Bob never showed up.", ["Robert"]],
      ["Yeah never showed up.", ["Sam", "Sam Lee"]],
      ["Lol never showed up.", ["Sam", "Sam Lee"]],
      ["Yep never showed up.", ["Sam", "Sam Lee"]],
      ["Wow never showed up.", ["Sam", "Sam Lee"]],
      ["Classic never showed up.", ["Sam", "Sam Lee"]],
    ];
    for (const [text, names] of rows) {
      const f = feedbackOf(text, names);
      expect(f.otherNoShow, text).toBe(true);
      expect(f.sentiment, text).toBe("negative");
    }
  });
});
