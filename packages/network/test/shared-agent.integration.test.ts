// spec/signedInbox.md, "Story: Handle each signed message once without delaying consent"
// spec/soloConciergeJourney.md, "Story: Get current public ideas without involving other members"
// spec/travelPresenceJourney.md, "Story: Keep my travel dates in the app that owns them"
// Real service, HTTP and PostgreSQL. Only OTP/provider delivery boundaries are controlled.
import { fetchWithHost } from "../../core/src/runtime/fetch.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { setTimeout as sleep } from "node:timers/promises";
import {afterAll, beforeAll, expect, test, vi} from "vitest";
import {createHash, randomUUID} from "node:crypto";
import {SQL} from "../../core/src/runtime/postgres.ts";
import {publicAppId, type AppId, ALL_SEED_VENUES, CITY_TZ, SimClock, MINUTE, DAY, computeProspectHmacHash, fromLocal} from "@thenetwork/core";
import {cloneTestDb, DEV_PG_PORT} from "../../db/dev-pg.ts";
import {APPS, type AppInfo} from "../../platform/src/apps.ts";
import {upsertVenue} from "../../platform/src/venue-store.ts";
import {svcSign} from "../../core/src/svc/svc-auth.ts";
import {TURN_PATH, TURN_RECEIPT_PATH, type TurnRequest, type TurnReceiptRequest} from "../../core/src/svc/contract.ts";
import {BlooioAdapter, DryRunAdapter} from "../service/channel.ts";
import type { SendRequest } from "../../blooio/src/types.ts";
import {CONTEXT_UNAVAILABLE_REPLY, lookingForAsk, NetworkService} from "../service/service.ts";
import {inboxKeepMs} from "../../core/src/generated/platformRetention.ts";
import {turnTombstoneKeepMs} from "../../core/src/generated/signedInbox.ts";
import { loveOnboarding } from "../service/packs.ts";
import { loadSnapshot } from "../service/snapshot.ts";
import type { NetworkState } from "../src/network.ts";
import {networkRoutePolicy, routeEnvelopeAllowed} from "../service/route-authority.ts";
import { importPublicEvents } from "../service/import-public-events.ts";
import { readPublicEvents } from "../service/public-events.ts";
import { applyBaseProfileGrants } from "../service/base-profile-share.ts";
import { brandOf, copyFor } from "../src/copy.ts";
import { resolveConsent } from "../../platform/src/consent.ts";

const db = `network_signed_turn_${randomUUID().replaceAll("-", "")}`;
const admin = new SQL({url:`postgres://${process.env.USER ?? "postgres"}@127.0.0.1:${DEV_PG_PORT}/postgres`, max:1});
const url = `postgres://${process.env.USER ?? "postgres"}@127.0.0.1:${DEV_PG_PORT}/${db}`;
const secret = "synthetic-shared-agent-test-secret-20261009";
const clock = new SimClock(Date.UTC(2026, 9, 9, 16));
let sql: SQL, service: NetworkService, server: HttpServer;
let escaped = 0, code = "";
const lineSends: SendRequest[] = [];
const start = async (routePolicy?: Record<string, unknown>, collectedQueue = false, venueProviderFetch?: typeof fetch) => {
  // Only this test's newly created database changes realm markers. The service's
  // normal staging/database mismatch guard stays intact.
  const [realm] = await sql`select current_database() as database,value from platform.settings where key='environment'`;
  if (realm?.database !== db || !["dev","staging"].includes(realm.value)) throw new Error("Owned test realm required");
  await sql`update platform.settings set value=${routePolicy ? "staging" : "dev"} where key='environment'`;
  service = new NetworkService({url, clock, photoStorage:null, instance:"signed-turn-integration",
    env:{PLATFORM_ENV:routePolicy ? "staging" : "dev", PLATFORM_HASH_KEY:"synthetic-route-test-hash-key", SERVICE_TURN_SECRET:secret, NETWORK_ALLOW_MINORS:"1", ...(routePolicy ? {NETWORK_ROUTE_AUTHORITY_POLICY:JSON.stringify(routePolicy)} : {}), ...(venueProviderFetch ? { GOOGLE_PLACES_API_KEY: "fixture-places-key" } : {})}, networks:[{id:"ntwrk:nyc",matchingEnabled:false},{id:"love:nyc",matchingEnabled:false},{id:"friendship:nyc",matchingEnabled:false}],
    venueProviderFetch,
    network:{seed:1}, publicApi:{minStartMs:0,minVerifyMs:0,otp:{name:"fixture",send:async () => {code="314159";return {code};}}},
    adapter:(_net, rt) => {
      if (collectedQueue) return new BlooioAdapter({ app: rt.app.id, city: rt.city, from: "+12125550160", clock, env: {}, log: () => {},
        provider: { kind: "sim", send: async request => {
          if (request.context?.kind === "reply") { escaped++; throw new Error("The signed reply left its collector"); }
          lineSends.push(request);
          return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
        } } });
      const a = new DryRunAdapter(() => {});
      a.direct = async () => { escaped++; return "dry_run"; };
      a.deliver = async rows => { escaped += rows.length; return rows.map(r => ({ id: r.id, status: "dry_run" })); };
      return a;
    },log:()=>{},
  });
  await service.start();
  server=await serveHttp({hostname:"127.0.0.1",port:0,fetch:req=>new URL(req.url).pathname.startsWith("/api/")?service.publicFetch(req):service.fetch(req)});
};
const turn = (id:string, from:string, text:string, app?:AppId):TurnRequest => ({messageId:id,from,text,channel:"blooio",to:null,transport:"imessage",receivedAt:clock.now(),...(app?{app: publicAppId(app)}:{})});
const post = async (input:TurnRequest, signedPath=TURN_PATH) => {
  const body=JSON.stringify(input);
  return fetch(new URL(TURN_PATH,server.url),{method:"POST",headers:{"content-type":"application/json",...await svcSign(secret,{method:"POST",path:signedPath,id:input.messageId,body,nowS:Math.floor(clock.now()/1000)})},body});
};
const receipt = async (input:TurnReceiptRequest) => {
  const body=JSON.stringify(input);
  return fetch(new URL(TURN_RECEIPT_PATH,server.url),{method:"POST",headers:{"content-type":"application/json",...await svcSign(secret,{method:"POST",path:TURN_RECEIPT_PATH,id:`${input.messageId}:receipt`,body,nowS:Math.floor(clock.now()/1000)})},body});
};
beforeAll(async()=>{await cloneTestDb(db,{skipUp:true});console.info(`[owned-db] ${db}`);sql=new SQL({url,max:2});await start();},120_000);
afterAll(async () => {
  try {
    await server?.stop(true);
    await service?.close();
    await sql?.close();
    if (process.env.LIVE_TEST_DROP_SIGNED_FIXTURE_DB === "1") await admin.unsafe(`drop database if exists ${db}`);
  } finally {
    await admin.close();
  }
});

test("signed turns collect direct replies, replay immutable JSON and isolate concurrent users/channels",async()=>{
  const input=turn("help-one","+12125550111","HELP");
  const r=await post(input);expect(r.status).toBe(200);expect(r.headers.get("cache-control")).toContain("no-store");
  const initial=await r.json() as any;
  expect(initial.outcome).toBe("handled");expect(initial.delivery).toBe("collected");expect(initial.replyKind).toBe("compliance");expect(initial.replies.length).toBe(1);expect(initial.replyIds.length).toBe(1);
  expect(await (await post(input)).json()).toEqual(initial);
  expect((await post({...input,text:"STOP"})).status).toBe(409);
  expect((await post(turn("bad-path","+12125550112","HELP"),"/wrong/internal/turn")).status).toBe(401);
  const two=await Promise.all([post(turn("parallel","+12125550113","HELP")),post(turn("parallel-other","+12125550114","HELP"))]);
  expect(two.map(r=>r.status)).toEqual([200,200]);
  const cross={...input,channel:"twilio" as const};expect((await post(cross)).status).toBe(200);
  const [row]=await sql`select sender,event,jsonb_typeof(response) as type,replies from platform.inbound where id='msg:blooio:help-one'`;
  expect(row.sender).toBeNull();expect(row.event).toBeNull();expect(row.type).toBe("object");expect(row.replies.length).toBe(1);
  expect(escaped).toBe(0);
},60_000);

test("a signed Blooio reply binds the provider parent and keeps STOP independent of that parent", async () => {
  const from = "+12125550682";
  const input = { ...turn("existing-thread", from, "HELP"), replyToMessageId: "msg_older_prompt" };
  const result = await post(input);
  expect(result.status).toBe(200);
  expect(await (await post(input)).json()).toEqual(await result.json());
  expect((await post({ ...input, replyToMessageId: "msg_other" })).status).toBe(409);
  expect((await post({ ...input, channel: "twilio" })).status).toBe(400);
  for (const replyToMessageId of ["", "  ", "multi\nline", "a\u0000b", "x".repeat(513)]) {
    expect((await post({ ...input, replyToMessageId })).status).toBe(400);
  }
  const stopped = await post({ ...turn("stop-other-thread", from, "STOP"), replyToMessageId: "msg_unrelated" });
  expect(stopped.status).toBe(200);
  expect(await stopped.json()).toMatchObject({ outcome: "handled", consent: { state: "opted_out", scope: "all" } });
}, 60_000);

test("a domain command must name the domain it turns on or off", async () => {
  const phone = "+12125550186", before = escaped;
  const say = async (id: string, text: string) => {
    clock.advance(MINUTE);
    const response = await post(turn(id, phone, text));
    expect(response.status).toBe(200);
    return ((await response.json() as any).replies ?? []).join(" ") as string;
  };
  const domainReply = /^(?:(?:Love|Friendship|Career).* (?:is|are) (?:back )?on\.|Turned (?:on|off)|Active lanes)/;
  await say("domain-object-start", "hello");
  await say("domain-object-join", "Noa, 31");
  await say("domain-object-apps", "friendship");
  const apps = async () => (await service.people.memberships((await service.accounts.personFor(phone))!.id)).map(m => `${m.app}:${m.state}`).sort();
  const prose = ["I love my friends", "Can you add a dinner date on Friday", "join a run club with friends", "leave work early, want to grab drinks", "drop the dinner date",
    "add the business address to the invite"];
  for (const [i, text] of prose.entries()) expect(await say(`domain-object-prose-${i}`, text), text).not.toMatch(domainReply);
  expect(await apps()).toEqual(["friendship:active", "ntwrk:active"]);
  const commands = ["enable love", "enable dating", "also match me for dating and business", "turn off my work matching",
    "start dating & friends again please", "pause dating for 2 weeks", "pause dating for a week", "pause dating until January",
    "stop dating for now", "I want to stop dating for a while", "stop dating for a bit", "stop dating, I met someone", "disable dating domain."];
  for (const [i, text] of commands.entries()) expect(await say(`domain-object-command-${i}`, text), text).toMatch(domainReply);
  expect(await say("domain-object-all-on", "enable dating and friends and business")).toMatch(/Active lanes: Love, Friendship, Career\.$/);
  expect(await say("domain-object-forever", "stop dating forever")).toBe("Turned off Love. Active lanes: Friendship, Career.");
  expect(await apps()).toContain("love:paused");
  await say("domain-object-forever-on", "enable dating");
  const optOuts = ["stop dating, my job is busy", "pause dating until my friends visit", "stop dating, everything else is fine",
    "stop dating for good", "stop dating pls", "stop dating now", "stop dating I met someone", "remove me from dating", "remove me from love", "stop all dating",
    "turn off the dating domain", "pause dating till january", "stop dating for a few weeks", "stop dating thanks", "stop dating ok",
    "stop dating asap", "disable the dating", "disable dating I met someone", "pause dating for two weeks", "no more dating texts"];
  for (const [i, text] of optOuts.entries()) {
    expect(await say(`domain-object-trailing-${i}`, text), text).toBe("Turned off Love. Active lanes: Friendship, Career.");
    await say(`domain-object-trailing-on-${i}`, "enable dating");
  }
  expect(await say("domain-object-list-off", "turn off dating, work")).toBe("Turned off Love, Career. Active lanes: Friendship.");
  expect(await apps()).toEqual(expect.arrayContaining(["love:paused", "career:paused"]));
  expect(await say("domain-object-oxford-on", "enable dating, friends, and business")).toMatch(/Active lanes: Love, Friendship, Career\.$/);
  expect(await say("domain-object-oxford-off", "disable dating, friends, and work")).toMatch(/^Turned off .*You have no active lanes/);
  expect(await say("domain-object-comma-on", "enable dating, friends")).toMatch(/Active lanes: Love, Friendship\.$/);
  expect(await say("domain-object-work-too", "match me for work too")).toMatch(/^Career is (?:back )?on\./);
  expect(await say("domain-object-everything", "stop everything")).toMatch(/^Turned off .*You have no active lanes/);
  expect(await say("domain-object-stop-texting", "stop texting me about dating")).toMatch(/^You're unsubscribed/);
  expect(await apps()).toContain("ntwrk:paused");
  expect(escaped).toBe(before);
}, 60_000);

test("a polite refusal closes only the current service question and does not restart the interview", async () => {
  const phone = "+12125550683";
  const send = async (id: string, body: string) => {
    clock.advance(MINUTE);
    const input = turn(id, phone, body);
    const first = await post(input);
    expect(first.status).toBe(200);
    const answer = await first.json();
    expect(await (await post(input)).json()).toEqual(answer);
    return answer;
  };
  await send("offer-hello", "JOIN NETWORK");
  await send("offer-joined", "Mia, 29, San Francisco");
  const pending = () => service.people.getPending(service.accounts.phoneHash(phone), "looking_for");
  expect(await pending()).toMatchObject({ app: "ntwrk" });
  const later = await send("offer-later", "No thanks, not now.");
  expect(later).toMatchObject({ outcome: "handled", app: "ntwrk", reason: "membership_status" });
  expect(later.replies).toHaveLength(1);
  expect(later.replies[0]).toMatch(/no lane turned on yet/i);
  expect(later.replies[0]).not.toMatch(/\?|Hi Mia|what would you like|tell me|solo idea/i);
  expect(await pending()).toBeUndefined();
  expect(await sql`select app_id from platform.consent_events where e164=${phone} and source='looking_for'`).toHaveLength(0);
}, 60_000);

test("a quoted answer to an unrelated message does not opt into other services", async () => {
  const phone = "+12125550684";
  const send = async (id: string, body: string, parent?: string) => {
    clock.advance(MINUTE);
    const result = await post({ ...turn(id, phone, body), to: "+12125550160", ...(parent ? { replyToMessageId: parent } : {}) });
    expect(result.status).toBe(200);
    return result.json();
  };
  await send("quote-hello", "JOIN NETWORK");
  await send("quote-joined", "Dee, 29, San Francisco");
  const pending = () => service.people.getPending(service.accounts.phoneHash(phone), "looking_for");
  expect(await pending()).toMatchObject({ app: "ntwrk" });
  await send("quote-other", "friends", "msg_older_question");
  expect(await pending()).toMatchObject({ app: "ntwrk" });
  const granted = () => sql`select app_id from platform.consent_events where e164=${phone} and source='looking_for'`;
  expect(await granted()).toHaveLength(0);
  await send("quote-own", "friends");
  expect(await granted()).toEqual([{ app_id: "friendship" }]);
  expect(await pending()).toBeUndefined();
}, 60_000);

test("signed answers to the enrollment question require a positive app choice", async () => {
  // spec/textEnrollment.md, "A current Network member's answer controls other-app enrollment"
  const cases = [
    { text: "I'm not interested at all", apps: [] },
    { text: "Friends, that's all", apps: ["friendship"] },
    { text: "Not everything", apps: [] },
    { text: "I don’t want friends, dating and work", apps: [] },
    { text: "No work, friends, dating", apps: [] },
    { text: "No friends, dating", apps: [] },
    { text: "Everything except friends, dating and work", apps: [] },
    { text: "No work, all three", apps: [] },
    { text: "give me all of them", apps: ["friendship", "love"] },
    { text: "Friends?", apps: [] },
    { text: "I want a climbing partner", apps: [] },
    { text: "What does dating mean?", apps: [] },
    { text: "Will my friends see me?", apps: [] },
    { text: "I already have a girlfriend", apps: [] },
    { text: "I don't have a job", apps: [] },
    { text: "A job", apps: [] },
    { text: "Dating isn't my thing", apps: [] },
    { text: "Partner", apps: [] },
    { text: "No idea. Friends I guess", apps: [] },
    { text: "All three?", apps: [] },
    { text: "Maybe dating later.", apps: [] },
    { text: "I want friends. What does work include?", apps: [] },
    { text: "I just want to talk to a human about work", apps: [] },
    { text: "My friend asked me to type dating", apps: [] },
    { text: "I don’t want dating or work, just friends", apps: ["friendship"] },
    { text: "love", apps: ["love"] },
    { text: "friendship", apps: ["friendship"] },
    { text: "All apps except dating", apps: ["friendship"] },
    { text: "All three, please", apps: ["friendship", "love"] }, // The fixture runs both child apps.
  ];
  const actual = [];
  for (const [i, { text, apps }] of cases.entries()) {
    const phone = `+1212555${String(1200 + i)}`;
    const send = async (step: string, input: string) => {
      clock.advance(MINUTE);
      expect((await post(turn(`looking-for-${i}-${step}`, phone, input))).status).toBe(200);
    };
    const pending = () => service.people.getPending(service.accounts.phoneHash(phone), "looking_for");
    await send("hello", "Hello!");
    await send("join", "Ria, 30");
    expect(await pending()).toMatchObject({ app: "ntwrk" });
    await send("answer", text);
    const person = await service.accounts.personFor(phone);
    const memberships = (await service.people.memberships(person!.id)).map(membership => membership.app).filter(app => app !== "ntwrk").sort();
    const consent = await sql`select app_id from platform.consent_events where e164 = ${phone} and source = 'looking_for' order by app_id`;
    actual.push({ text, memberships, consent: consent.map(row => row.app_id), pending: !!await pending() });
  }
  expect(actual).toEqual(cases.map(({ text, apps }) => ({
    text, memberships: apps, consent: apps, pending: apps.length === 0,
  })));
}, 60_000);

// spec/memberAge.md, "Commit a stated age before projecting it across apps"
test("a sports score or height leaves a verified adult's age intact across signed app turns", async () => {
  const phone = "+12125550198";
  for (const app of [APPS.friendship, APPS.love]) {
    await service.accounts.invite(app, phone);
    const person = (await service.accounts.personFor(phone))!;
    const joined = await service.accounts.join(app, { e164: phone, personId: person.id }, {
      firstName: "Ari", age: 29, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
    });
    expect(joined.ok).toBe(true);
  }
  const person = (await service.accounts.personFor(phone))!;
  const controls = ["I am 3 and I am undefeated.", "I am 3 and my record is 3-1.", "I'm 5 and also my team won.", "I'm 5.5"];
  for (const [i, text] of controls.entries()) {
    expect((await post(turn(`ambiguous-number-keeps-adult-${i}`, phone, text, "friendship"))).status).toBe(200);
    expect(await service.accounts.lowestAge(phone, person)).toBe(29);
  }
  const age = turn("sports-real-age", phone, "I am 17 years old and my team won.", "friendship");
  expect((await post(age)).status).toBe(200);
  expect(await service.accounts.lowestAge(phone, person)).toBe(17);

  const fractionalBirthday = turn("fractional-birthday-adult-hold", phone, "I just turned 7.5.", "friendship");
  expect((await post(fractionalBirthday)).status).toBe(200);
  expect(await service.accounts.lowestAge(phone, person)).toBe(13);
  expect((await service.people.memberships(person.id)).map(member => member.state)).toEqual(["active", "active"]);

  const birthday = turn("sports-birthday-age", phone, "I just turned 12 and I am undefeated.", "friendship");
  expect((await post(birthday)).status).toBe(200);
  expect(await service.accounts.lowestAge(phone, person)).toBe(13);
}, 60_000);

// spec/memberAge.md, "Quoted age evidence does not change the sender"
test("a signed quoted youth cue does not restrict the adult sender", async () => {
  const app = APPS.friendship;
  const phone = "+12125550179";
  await service.accounts.invite(app, phone);
  const person = (await service.accounts.personFor(phone))!;
  const joined = await service.accounts.join(app, { e164: phone, personId: person.id }, {
    firstName: "Ari", age: 29, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
  });
  if (!joined.ok) throw new Error(`Age fixture signup failed: ${joined.error}`);
  const rt = service.runtimeFor(app.id)!;
  const ageState = async () => {
    const member = (await rt.pg.load())?.members.find(row => row.id === joined.membership.memberId);
    return { floor: await service.accounts.lowestAge(phone, person), minor: member?.minor, signal: member?.minorSignal };
  };
  for (const [i, text] of [
    'She said "I\'m 12."',
    "She said “I’m underage.”",
    'He said "She said ‘I’m in seventh grade.’"',
    "I overheard a conversation: she is 15.",
    'Can we adapt what she said: "after school tomorrow"?',
    "She said 'I’m underage.'",
    'I heard her say, "I’m underage."',
    'Can you check the dialogue: "I’m underage."',
    'The character whispered, "I’m underage."',
    'The copy reads, "After school tomorrow."',
    'I told her "Mara said ‘I’m underage.’"',
    'I said “I’m 17.”',
    'Yesterday she told me “I’m underage.”',
    'Yesterday I told her she said “I’m underage.”',
    'Yesterday I read a draft: “I’m underage.”',
  ].entries()) {
    clock.advance(MINUTE);
    expect((await post(turn(`quoted-youth-${i}`, phone, text, app.id))).status).toBe(200);
    expect(await ageState(), text).toEqual({ floor: 29, minor: false, signal: false });
  }
  clock.advance(MINUTE);
  expect((await post(turn("own-quoted-youth-cue", phone, 'Yesterday I told her “I’m underage.”', app.id))).status).toBe(200);
  expect(await ageState()).toEqual({ floor: 29, minor: true, signal: true });
  clock.advance(MINUTE);
  expect((await post(turn("own-youth-cue", phone, "I'm underage.", app.id))).status).toBe(200);
  expect(await ageState()).toEqual({ floor: 17, minor: true, signal: true });
}, 60_000);

// spec/memberAge.md, "Quoted age evidence does not change the sender"
test("a signed unfinished draft does not set the adult sender's exact age", async () => {
  const phone = "+12125550176";
  const app = APPS.friendship;
  await service.accounts.invite(app, phone);
  const person = (await service.accounts.personFor(phone))!;
  const joined = await service.accounts.join(app, { e164: phone, personId: person.id }, {
    firstName: "Ari", age: 29, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
  });
  if (!joined.ok) throw new Error(`Age fixture signup failed: ${joined.error}`);
  clock.advance(MINUTE);
  expect((await post(turn("unclosed-quoted-draft-age", phone, 'Can you proofread this draft: "Hello. Age: 15', app.id))).status).toBe(200);
  expect(await service.accounts.lowestAge(phone, person)).toBe(29);
  const member = (await service.runtimeFor(app.id)!.pg.load())?.members.find(row => row.id === joined.membership.memberId);
  expect(member).toMatchObject({ minor: false, minorSignal: false, age: 29 });
}, 60_000);

// spec/memberAge.md, "Quoted age evidence does not change the sender"
test("fresh Love onboarding preserves the member's age and matching tags across a quoted age", () => {
  const now = clock.now();
  const fresh = loveOnboarding.read(undefined, "I'm a woman looking for men.", [], { now, age: 29 });
  expect(fresh.state).toMatchObject({ age: { value: 29 }, minor: false, declined: false });
  expect(fresh.tags.some(tag => tag.tag.startsWith("romance:"))).toBe(true);

  for (const text of [
    'She said "Hello. Age: 12."',
    'Can you proofread this draft: "Hello. Age: 15',
    'The character whispered, "I’m in 7th grade."',
    'Can you check the dialogue: "I’m underage."',
    'One example: "I’m in middle school.',
    'I told her "Mara said ‘I’m underage.’"',
    'I said “I’m 17.”',
    'Yesterday she told me “I’m underage.”',
    'Yesterday I told her “I’m 17.”',
    'Yesterday I read a draft: “I’m underage.”',
    'She said "For a meme: ‘I’m underage.’"',
    'Translate this: “I’m underage.”',
    'Caption for the photo: "Hello. Age: 15',
    '“I’m in seventh grade.”',
    "He said 'my parents' place is too far. I'm 12 years old.'",
    'He said ‘my parents’ place is too far. I’m 12 years old.’',
    "She said 'cause I'm underage'",
  ]) {
    const quoted = loveOnboarding.read(fresh.state, text, [], { now, age: 29 });
    expect(quoted.state, text).toMatchObject({ age: { value: 29 }, minor: false, declined: false });
    expect(quoted.tags, text).toEqual(fresh.tags);
  }

  for (const text of [
    'Yesterday, I told her “I’m underage.”',
    'I’ve literally said “I’m underage.”',
    'Yesterday I told her “I’m in 7th grade.”',
    "I replied late 'cause I'm underage.",
    'I replied late ’cause I’m underage.',
    'I replied late, ’cause I’m underage.',
    "She said 'we are friends' and I'm underage.",
  ]) {
    const restricted = loveOnboarding.read(fresh.state, text, [], { now, age: 29 });
    expect(restricted.state, text).toMatchObject({ age: { value: 29 }, minor: true, declined: false });
    expect(restricted.tags).toEqual([]);
  }

  const own = loveOnboarding.read(fresh.state, "I'm in 7th grade.", [], { now, age: 29 });
  expect(own.state).toMatchObject({ age: { value: 12 }, minor: true, declined: false });
  expect(own.tags).toEqual([]);
}, 60_000);

test.each([
  ["third-party nested quote", "+17185550182", 'She said "For a meme: ‘I’m underage.’"', 29, false],
  ["translation of quoted dialogue", "+17185550183", 'Translate this: “I’m underage.”', 29, false],
  ["unfinished caption with an exact age", "+17185550184", 'Caption for the photo: "Hello. Age: 15', 29, false],
  ["a possessive in reported speech", "+17185550185", "He said 'my parents' place is too far. I'm 12 years old.'", 29, false],
  ["a direct disclosure after an elision", "+17185550186", "I replied late 'cause I'm underage.", 17, true],
  ["a direct disclosure after a closing quote", "+17185550187", "She said 'we are friends' and I'm underage.", 17, true],
  ["reported speech beginning with an elision", "+17185550188", "She said 'cause I'm underage'", 29, false],
  ["a direct disclosure after a comma and elision", "+17185550189", "I replied late, ’cause I’m underage.", 17, true],
  ["a school year after an unfinished casual quote", "+17185550190", 'ugh "so tired. I\'m in high school', 29, true],
  ["a grade after an unfinished casual quote", "+17185550191", 'I love "the office. anyway i\'m in 10th grade', 29, true],
  ["a time after an unfinished casual quote", "+17185550192", 'ugh "so tired. I\'ll be 5 in a minute', 29, false],
  ["an adult birthday after an unfinished casual quote", "+17185550193", 'I love "the office. I\'m turning 30 next month', 29, false],
])("a signed review attributes age evidence for %s", async (scenario, phone, text, floor, minor) => {
  const app = APPS.friendship;
  await service.accounts.invite(app, phone);
  const person = (await service.accounts.personFor(phone))!;
  const joined = await service.accounts.join(app, { e164: phone, personId: person.id }, {
    firstName: "Ari", age: 29, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
  });
  if (!joined.ok) throw new Error(joined.error);
  clock.advance(MINUTE);
  expect((await post(turn(scenario, phone, text, app.id))).status).toBe(200);
  const stored = (await service.runtimeFor(app.id)!.pg.load())?.members.find(row => row.id === joined.membership.memberId);
  const state = { floor: await service.accounts.lowestAge(phone, person), minor: stored?.minor, signal: stored?.minorSignal };
  expect(state, text).toEqual({ floor, minor, signal: minor });
}, 60_000);

// spec/travelPresence.md, "Story: Tell the Network my travel dates"
test("signed travel stores one coarse trip in the routed app and never guesses missing dates", async () => {
  const phone = "+12125550155";
  for (const app of [APPS.friendship, APPS.love]) {
    await service.accounts.invite(app, phone);
    const person = (await service.accounts.personFor(phone))!;
    const joined = await service.accounts.join(app, { e164: phone, personId: person.id }, {
      firstName: "Ari", age: 29, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
    });
    expect(joined.ok).toBe(true);
  }
  const trips = () => sql`select p.app_id, p.city, p.from_at, p.to_at, p.areas, m.home_city from network.presence p
    join network.members m on m.app_id=p.app_id and m.id=p.member_id
    join platform.phone_identities ph on ph.person_id=m.person_id
    where ph.e164=${phone} and p.type='temporary'`;
  const declare = (id: string, text: string) => post(turn(id, phone, text, "friendship"));
  const before = escaped;
  const unclear = await declare("travel-unclear", "I'll be in SF the 10th to the 14th.");
  expect(unclear.status).toBe(200);
  expect((await unclear.json()).replies[0]).toContain("YYYY-MM-DD");
  expect(await trips()).toHaveLength(0);
  for (const [id, text] of [["travel-gym", "I'm going to LA Fitness"], ["travel-beach", "I'm visiting La Jolla next week"], ["travel-museum", "I'm heading to SF MoMA"]]) {
    const place = await declare(id!, text!);
    expect(place.status).toBe(200);
    expect((await place.json()).reason).not.toBe("travel_presence");
  }
  const statement = "I will be in San Francisco from 2026-10-31 until 2026-11-02.";
  const stranger = await post(turn("travel-not-member", "+12125550156", statement, "friendship"));
  expect(stranger.status).toBe(200);
  expect(await stranger.json()).toMatchObject({ memberId: null, reason: "travel_presence", replies: [] });
  expect(await service.accounts.personFor("+12125550156")).toBeUndefined();
  const request = turn("travel-valid", phone, statement, "friendship");
  const first = await post(request);
  expect(first.status).toBe(200);
  const accepted = await first.json();
  expect(accepted).toMatchObject({ app: publicAppId("friendship"), reason: "travel_presence", replyKind: "reply", replies: [expect.stringContaining("Saved in friends.help")] });
  expect(await (await post(request)).json()).toEqual(accepted);
  expect((await (await declare("travel-duplicate", statement)).json()).replies[0]).toContain("Already saved");
  expect((await (await declare("travel-conflict", "I will be in Los Angeles from 2026-11-01 until 2026-11-03.")).json()).replies[0]).toContain("overlap");
  expect(await trips()).toEqual([expect.objectContaining({
    app_id: "friendship", city: "sf", home_city: "nyc", areas: [],
    from_at: new Date("2026-10-31T07:00:00Z"), to_at: new Date("2026-11-02T08:00:00Z"),
  })]);
  expect(escaped).toBe(before);
  expect((await declare("travel-stop", "STOP")).status).toBe(200);
  const lockedReplay = await post(request);
  expect(lockedReplay.status).toBe(409);
  expect(await lockedReplay.json()).toEqual({ error: "turn_travel_account_changed", retryable: false });
}, 60_000);

// spec/travelPresence.md, "Story: Tell the Network my travel dates"; spec/product/stories.md F26
test("a trip cancellation text removes the saved trip", async () => {
  const phone = "+12125550211", otherPhone = "+12125550212", strangerPhone = "+12125550213", app = APPS.friendship;
  const join = async (e164: string) => {
    await service.accounts.invite(app, e164);
    const person = (await service.accounts.personFor(e164))!;
    const joined = await service.accounts.join(app, { e164, personId: person.id }, {
      firstName: "Ari", age: 29, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
    });
    if (!joined.ok) throw new Error(joined.error);
    return joined.membership.memberId;
  };
  const memberId = await join(phone);
  const otherId = await join(otherPhone);
  const day = (offset: number) => new Date(clock.now() + offset * DAY).toISOString().slice(0, 10);
  const tripsOf = (id: string) => sql`select city from network.presence where app_id=${app.id}
    and member_id=${id} and type='temporary' order by city`;
  const declare = (id: string, text: string) => post(turn(id, phone, text, "friendship"));
  const chicago = `I will be in Chicago from ${day(20)} until ${day(22)}.`;
  expect((await (await declare("travel-cancel-save", chicago)).json()).replies[0]).toContain("Saved in friends.help");
  expect((await (await post(turn("travel-cancel-other", otherPhone, chicago, "friendship"))).json()).replies[0]).toContain("Saved in friends.help");
  expect((await (await declare("travel-cancel-sf", `I will be in San Francisco from ${day(30)} until ${day(32)}.`)).json()).replies[0]).toContain("Saved in friends.help");
  expect((await (await declare("travel-cancel-chicago-again", `I will be in Chicago from ${day(40)} until ${day(42)}.`)).json()).replies[0]).toContain("Saved in friends.help");
  expect(await tripsOf(memberId)).toEqual([{ city: "chicago" }, { city: "chicago" }, { city: "sf" }]);
  const strangerCancel = await post(turn("travel-cancel-stranger", strangerPhone, "my trip to Chicago is cancelled", "friendship"));
  expect(strangerCancel.status).toBe(200);
  expect(await strangerCancel.json()).toMatchObject({ outcome: "handled", reason: "travel_presence", replies: [] });
  expect(await service.accounts.personFor(strangerPhone)).toBeUndefined();
  const cancelled = await declare("travel-cancel-text", "my trip to Chicago is cancelled");
  expect(cancelled.status).toBe(200);
  expect(await tripsOf(memberId)).toEqual([{ city: "chicago" }, { city: "sf" }]);
  const removedReply = (await cancelled.json()).replies[0];
  expect(removedReply).toContain("Removed");
  expect(removedReply).toContain(day(20));
  expect(removedReply).toContain(day(22));
  const cancelledAgain = await declare("travel-cancel-text-again", "my trip to Chicago is cancelled");
  expect(cancelledAgain.status).toBe(200);
  expect(await tripsOf(memberId)).toEqual([{ city: "sf" }]);
  expect((await cancelledAgain.json()).replies[0]).toContain(day(40));
  expect(await tripsOf(otherId)).toEqual([{ city: "chicago" }]);
}, 60_000);

// spec/travelPresence.md, "Story: Tell the Network my travel dates": exact calendar dates written month/day
test("a travel text with month/day dates saves the trip", async () => {
  const phone = "+12125550214", app = APPS.friendship;
  await service.accounts.invite(app, phone);
  const person = (await service.accounts.personFor(phone))!;
  const joined = await service.accounts.join(app, { e164: phone, personId: person.id }, {
    firstName: "Ari", age: 29, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
  });
  if (!joined.ok) throw new Error(joined.error);
  const day = (offset: number) => new Date(clock.now() + offset * DAY).toISOString().slice(0, 10);
  const monthDay = (iso: string) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`;
  const trips = () => sql`select city from network.presence where app_id=${app.id}
    and member_id=${joined.membership.memberId} and type='temporary'`;
  const saved = await post(turn("travel-month-day", phone, `I'll be in Chicago ${monthDay(day(20))}-${monthDay(day(22))}`, "friendship"));
  expect(saved.status).toBe(200);
  const reply = (await saved.json()).replies[0];
  expect(reply).toContain("Saved in friends.help");
  expect(reply).toContain(`from ${day(20)} until ${day(23)}`);
  expect(await trips()).toEqual([{ city: "chicago" }]);
}, 60_000);

// spec/product/stories.md F20, "Text controls change permission before later sends"
test("a quiet hours text updates the saved quiet hours", async () => {
  const phone = "+12125550199", app = APPS.friendship;
  await joinFriendshipByText(phone, "quiet-hours");
  const quiet = async () => {
    const [row] = await sql`select m.prefs from network.members m
      join platform.phone_identities ph on ph.person_id=m.person_id
      where ph.e164=${phone} and m.app_id=${app.id}`;
    return row.prefs.quietHours;
  };
  expect(await quiet()).toEqual([21, 9]);
  const say = (id: string, text: string) => { clock.advance(MINUTE); return post(turn(id, phone, text, "friendship")); };
  const emptying = await say("quiet-after-9", "Don't text me after 9am.");
  expect(((await emptying.json()).replies as string[]).join(" ")).toContain("turn quiet hours off");
  expect(await quiet()).toEqual([21, 9]);
  const hey = await say("quiet-hey-after-10", "Hey, don't text me after 10pm.");
  expect(((await hey.json()).replies as string[]).join(" ")).toContain("22:00");
  expect(await quiet()).toEqual([22, 9]);
  const later = await say("quiet-after-10", "Please don't text me after 10 pm");
  expect(((await later.json()).replies as string[]).join(" ")).toContain("22:00");
  expect(await quiet()).toEqual([22, 9]);
  const polite = await say("quiet-after-10-please", "Don't text me after 10pm please.");
  expect(((await polite.json()).replies as string[]).join(" ")).toContain("22:00");
  expect(await quiet()).toEqual([22, 9]);
  const earlier = await say("quiet-before-7", "don't text me before 7 am");
  expect(((await earlier.json()).replies as string[]).join(" ")).toContain("07:00");
  expect(await quiet()).toEqual([22, 7]);
  const halfHour = await say("quiet-after-1030", "don't text me after 10:30 pm");
  expect(((await halfHour.json()).replies as string[]).join(" ")).toContain("22:30 to 07:00");
  expect(await quiet()).toEqual([22.5, 7]);
  const keepHalfHour = await say("quiet-before-8", "don't text me before 8 am");
  expect(((await keepHalfHour.json()).replies as string[]).join(" ")).toContain("22:30 to 08:00");
  expect(await quiet()).toEqual([22.5, 8]);
  const both = await say("quiet-both-bounds", "Don't text me after 11pm or before 8am.");
  expect(((await both.json()).replies as string[]).join(" ")).toContain("23:00");
  expect(await quiet()).toEqual([23, 8]);
  const quarter = await say("quiet-quarter-hour", "Don't text me after 10:15pm.");
  expect(((await quarter.json()).replies as string[]).join(" ")).toContain("whole local hours");
  expect(await quiet()).toEqual([23, 8]);
  const quoted = await say("quiet-quoted", "my sister said \"don't text me after 8 pm\"");
  expect((((await quoted.json()).replies ?? []) as string[]).join(" ")).not.toContain("Quiet hours are");
  expect(await quiet()).toEqual([23, 8]);
  const dotted = await say("quiet-dotted-pm", "Don't text me after 10 p.m.");
  expect(((await dotted.json()).replies as string[]).join(" ")).toContain("22:00 to 08:00");
  expect(await quiet()).toEqual([22, 8]);
  const dottedBoth = await say("quiet-dotted-both", "Don't text me after 10 p.m. or before 7 a.m.");
  expect(((await dottedBoth.json()).replies as string[]).join(" ")).toContain("22:00 to 07:00");
  expect(await quiet()).toEqual([22, 7]);
  const dottedBack = await say("quiet-dotted-back", "Don't text me after 11 p.m. or before 8 a.m.");
  expect(((await dottedBack.json()).replies as string[]).join(" ")).toContain("23:00 to 08:00");
  expect(await quiet()).toEqual([23, 8]);
  const spaced = await say("quiet-spaced-pm", "don't text me after 10 p. m.");
  expect(((await spaced.json()).replies as string[]).join(" ")).toContain("22:00 to 08:00");
  expect(await quiet()).toEqual([22, 8]);
  const tagged = await say("quiet-tagged-pm", "don't text me after 9 p.m. ok?");
  expect(((await tagged.json()).replies as string[]).join(" ")).toContain("21:00 to 08:00");
  expect(await quiet()).toEqual([21, 8]);
  const separate = await say("quiet-separate-stop", "Don't text me after 10pm, stop.");
  expect(((await separate.json()).replies as string[]).join(" ")).toContain("unsubscribed");
  expect(await quiet()).toEqual([21, 8]);
  const refuser = "+12125550491";
  await joinFriendshipByText(refuser, "quiet-ever-again");
  clock.advance(MINUTE);
  const everAgain = await post(turn("quiet-ever-again-stop", refuser, "dont text me after 10 p.m. ever again", "friendship"));
  expect(await everAgain.json()).toMatchObject({ consent: { state: "opted_out", app: null, scope: "all" } });
  expect(await sql`select app_id from platform.consent_events where e164=${refuser} and state='opted_out'`).toEqual([{ app_id: null }]);
}, 60_000);

test("a saved travel window keeps its exact signed reply after the runtime stops", async () => {
  const phone = "+12125550173", app = APPS.friendship;
  const joined = await service.accounts.join(app, { e164: phone, personId: null }, {
    firstName: "Remy", age: 31, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
  });
  if (!joined.ok) throw new Error(`Travel fixture signup failed: ${joined.error}`);
  const rt = service.runtimeFor(app.id)!;
  const original = rt.unitOfWork.bind(rt);
  const request = turn("travel-committed-before-runtime-stop", phone,
    "I will be in San Francisco from 2026-11-29 until 2026-12-02.", app.id);
  let stopped = false;
  rt.unitOfWork = async (fn, scheduling) => {
    const result = await original(fn, scheduling);
    if (result === "travel_presence") {
      stopped = true;
      throw new Error("Fixture runtime stopped after its save");
    }
    return result;
  };
  let response: Response;
  try {
    response = await post(request);
  } finally {
    rt.unitOfWork = original;
  }
  expect(stopped).toBe(true);
  const saved = await sql`select city from network.presence where app_id=${app.id}
    and member_id=${joined.membership.memberId} and type='temporary'`;
  expect(saved).toEqual([{ city: "sf" }]);
  expect(response.status).toBe(200);
  const reply = await response.json();
  expect(reply).toMatchObject({ app: publicAppId("friendship"), reason: "travel_presence", replies: [expect.stringContaining("Saved in friends.help")] });
  const replay = await post(request);
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(reply);
  expect(await sql`select city from network.presence where app_id=${app.id}
    and member_id=${joined.membership.memberId} and type='temporary'`).toEqual(saved);
}, 15_000);

// spec/standingIntentManagement.md, "Reconcile older saved controls during the first normal save"
test("reconciles legacy intent controls for the current app and owner once and preserves timestamps", async () => {
  const phone = "+12125550165", inactivePhone = "+12125550166";
  async function join(app: AppInfo, e164: string) {
    await service.accounts.invite(app, e164);
    const person = (await service.accounts.personFor(e164))!;
    const joined = await service.accounts.join(app, { e164, personId: person.id }, {
      firstName: "Ari", age: 29, consent: { sms: true, wording: app.consent.text },
    });
    if (!joined.ok) throw new Error("Intent reconciliation fixture join failed");
    return joined.membership.memberId;
  }
  const owner = await join(APPS.friendship, phone);
  const inactive = await join(APPS.friendship, inactivePhone);
  const otherApp = await join(APPS.love, phone);
  const now = clock.now();
  const old = new Date(now - DAY), expired = new Date(now - 60 * DAY), newer = new Date(now + MINUTE);
  const raw = [
    { id: "legacy-pause", app: "friendship", member: owner, status: "active", at: old },
    { id: "legacy-close", app: "friendship", member: owner, status: "paused", at: old },
    { id: "legacy-done", app: "friendship", member: owner, status: "closed", at: old },
    { id: "legacy-expired", app: "friendship", member: owner, status: "active", at: expired },
    { id: "legacy-newer", app: "friendship", member: owner, status: "active", at: newer },
    { id: "legacy-job", app: "friendship", member: owner, status: "active", at: old, details: "career:job legacy fixture" },
    { id: "legacy-inactive", app: "friendship", member: inactive, status: "active", at: old },
    { id: "legacy-other-app", app: "love", member: otherApp, status: "active", at: old },
    { id: "legacy-unselected", app: "friendship", member: owner, status: "active", at: old },
  ];
  await sql`insert into network.intents ${sql(raw.map(row => ({
    id: row.id, app_id: row.app, member_id: row.member, objective: "Looking for something", category: "hobby", status: row.status,
    created_at: row.at, horizon_days: 60, details: row.details ?? null,
  })))}`;
  await sql`update platform.memberships set state = 'paused' where app_id = 'friendship' and member_id = ${inactive}`;
  const [prior] = await sql<{ state: NetworkState }[]>`select state from network.network_state where id = 'friendship:nyc'`;
  const state = prior!.state;
  state.savedAt = now;
  delete state.legacyIntentRowsReconciled;
  state.members.find(m => m.id === owner)!.intentControls = {
    "stored:legacy-pause": "PauseControl", "stored:legacy-close": "CloseControl", "stored:legacy-done": "PauseControl",
    "stored:legacy-expired": "PauseControl", "stored:legacy-newer": "CloseControl", "stored:legacy-job": "CloseControl",
    "stored:legacy-other-app": "PauseControl", "stored:missing-legacy-row": "CloseControl", "learned:climb-partner": "PauseControl",
  };
  state.members.find(m => m.id === inactive)!.intentControls = {
    "stored:legacy-inactive": "PauseControl", "stored:legacy-unselected": "CloseControl",
  };
  await sql`update network.network_state set state = ${state}::jsonb where id = 'friendship:nyc'`;

  const snapshot = () => sql<{ id: string; status: string; created_at: Date; horizon_days: number }[]>`select id, status, created_at, horizon_days
    from network.intents where id like 'legacy-%' order by id`;
  const before = escaped;
  const result = await post(turn("legacy-intents-show", phone, "list my intents", "friendship"));
  expect(result.status).toBe(200);
  const listed: string = (await result.json()).replies[0];
  expect(listed.split("\n")[0]).toBe(`What you're looking for in ${APPS.friendship.name} (1/1)`);
  expect(listed.split("\n").at(-1)).toBe("Reply PAUSE 1, RESUME 1 or CLOSE 1.");
  const rows = await snapshot();
  expect([...rows]).toEqual(raw.map(row => ({
    id: row.id, status: row.id === "legacy-pause" ? "paused" : row.id === "legacy-close" ? "closed" : row.status,
    created_at: row.at, horizon_days: 60,
  })).sort((a, b) => a.id.localeCompare(b.id)));
  const [saved] = await sql<{ state: NetworkState }[]>`select state from network.network_state where id = 'friendship:nyc'`;
  expect(saved?.state.legacyIntentRowsReconciled).toBe(true);
  expect(saved?.state.members.find(m => m.id === owner)?.intentControls?.["learned:climb-partner"]).toBe("PauseControl");

  await server.stop(true);
  await service.close();
  await start();
  expect((await post(turn("legacy-intents-again", phone, "list my intents", "friendship"))).status).toBe(200);
  expect([...await snapshot()]).toEqual([...rows]);
  expect(escaped).toBe(before);
}, 60_000);

test("a Network member's list command shows the standing list and posts no Local Exchange listing", async () => {
  const phone = "+12125550361", before = escaped;
  const say = async (id: string, text: string) => {
    clock.advance(MINUTE);
    const response = await post(turn(id, phone, text));
    expect(response.status).toBe(200);
    return response.json() as Promise<any>;
  };
  expect(await say("standing-list-start", "hello")).toMatchObject({ app: "ntwrk", reason: "onboarding_asked" });
  const joined = await say("standing-list-join", "Ines, 34");
  expect(joined).toMatchObject({ app: "ntwrk", reason: "joined" });
  const person = (await service.accounts.personFor(phone))!;
  const membership = (await service.people.getMembership(person.id, "ntwrk"))!;
  await service.people.putMembership({ ...membership, profile: { ...membership.profile, lanesPreferences: { exchangeEnabled: true, publicTags: [] } } });
  const listings = () => sql`select title from network.exchange_items where member_id=${joined.memberId} order by created_at`;
  for (const [id, text] of [["standing-list-mine", "list my intents"], ["standing-list-standing", "List my standing intents."], ["standing-list-page", "list my intents 2"], ["standing-list-please", "list my intents please"], ["standing-list-thanks", "list my intents, thanks"]]) {
    expect(await say(id!, text!)).toMatchObject({ reason: "standing_intents", replies: [expect.stringMatching(/^Nothing is active for you in /)] });
  }
  expect(await listings()).toEqual([]);
  expect(await say("standing-list-sell", "Sell commuter bike $300 in Brooklyn")).toMatchObject({ reason: "exchange", replies: [expect.stringMatching(/^Posted EX-/)] });
  expect(await listings()).toEqual([{ title: "Sell commuter bike $300 in Brooklyn" }]);
  expect(await say("standing-list-sell-please", "Sell commuter bike $300 please")).toMatchObject({ reason: "exchange", replies: [expect.stringMatching(/^Posted EX-/)] });
  expect(await listings()).toEqual([{ title: "Sell commuter bike $300 in Brooklyn" }, { title: "Sell commuter bike $300 please" }]);
  expect(escaped).toBe(before);
}, 60_000);

test("a Network member's delete or cancel text closes their own Local Exchange listing", async () => {
  const phone = "+12125550362", before = escaped;
  const say = async (id: string, text: string) => {
    clock.advance(MINUTE);
    const response = await post(turn(id, phone, text));
    expect(response.status).toBe(200);
    return response.json() as Promise<any>;
  };
  expect(await say("exchange-delete-start", "hello")).toMatchObject({ app: "ntwrk", reason: "onboarding_asked" });
  const joined = await say("exchange-delete-join", "Remy, 33");
  expect(joined).toMatchObject({ app: "ntwrk", reason: "joined" });
  const person = (await service.accounts.personFor(phone))!;
  const membership = (await service.people.getMembership(person.id, "ntwrk"))!;
  await service.people.putMembership({ ...membership, profile: { ...membership.profile, lanesPreferences: { exchangeEnabled: true, publicTags: [] } } });
  const status = (ref: string) => sql`select status from network.exchange_items where member_id=${joined.memberId} and ref=${ref}`;
  const closes: [string, (ref: string) => string][] = [
    ["natural-delete", () => "delete my commuter bike listing"],
    ["natural-cancel", () => "Cancel my commuter bike listing please"],
    ["ref-delete", ref => `delete ${ref}`],
    ["ref-cancel", ref => `cancel listing ${ref}.`],
    ["index-delete", () => "delete 1"],
  ];
  for (const [id, close] of closes) {
    const posted = await say(`exchange-delete-post-${id}`, "Sell commuter bike $300 in Brooklyn");
    expect(posted).toMatchObject({ reason: "exchange", replies: [expect.stringMatching(/^Posted EX-/)] });
    const ref = /^Posted (EX-[A-P]{12})/.exec(posted.replies[0])![1]!;
    expect(await status(ref)).toEqual([{ status: "active" }]);
    expect(await say(`exchange-delete-${id}`, close(ref)), id).toMatchObject({ reason: "exchange", replies: [`Updated ${ref} (Sell commuter bike $300 in Brooklyn) to closed.`] });
    expect(await status(ref), id).toEqual([{ status: "closed" }]);
  }
  expect(await say("exchange-delete-question", "delete my commuter bike listing?")).not.toMatchObject({ reason: "exchange" });
  expect(escaped).toBe(before);
}, 60_000);

test("a Network member's question that names a seat or swap word does not post a Local Exchange listing", async () => {
  const phone = "+12125550363", before = escaped;
  const say = async (id: string, text: string) => {
    clock.advance(MINUTE);
    const response = await post(turn(id, phone, text));
    expect(response.status).toBe(200);
    return response.json() as Promise<any>;
  };
  expect(await say("exchange-question-start", "hello")).toMatchObject({ app: "ntwrk", reason: "onboarding_asked" });
  const joined = await say("exchange-question-join", "Tove, 32");
  expect(joined).toMatchObject({ app: "ntwrk", reason: "joined" });
  const person = (await service.accounts.personFor(phone))!;
  const membership = (await service.people.getMembership(person.id, "ntwrk"))!;
  await service.people.putMembership({ ...membership, profile: { ...membership.profile, lanesPreferences: { exchangeEnabled: true, publicTags: [] } } });
  const listings = () => sql`select title from network.exchange_items where member_id=${joined.memberId} order by created_at`;
  const questions = ["Can I bring a plus one?", "Where can I trade my old phone?", "Is there a way to swap apartments?", "What's the plus-one policy for dinners?", "Can I bring a plus one? Thanks!"];
  for (const [i, text] of questions.entries()) expect((await say(`exchange-question-${i}`, text)).reason, text).not.toBe("exchange");
  expect(await listings()).toEqual([]);
  const posts = ["Does anyone want my spare ticket?", "Can you post this for me? Spare ticket to the Knicks game Friday, $80", "Anyone selling a road bike?"];
  for (const [i, text] of posts.entries()) expect(await say(`exchange-question-post-${i}`, text), text).toMatchObject({ reason: "exchange", replies: [expect.stringMatching(/^Posted EX-/)] });
  expect(await listings()).toEqual(posts.map(title => ({ title })));
  expect(escaped).toBe(before);
}, 60_000);

// spec/soloConcierge.md, "Story: Get ideas for my own time"
// spec/product/stories.md, "Routing and authorization are app-bound"
// spec/soloConciergeJourney.md, "Story: Get current public ideas without involving other members"
test("a repeat join checks this membership and offers a real solo next step while introductions are paused", async () => {
  const phone = "+12125550982";
  const initialAt = clock.now() + MINUTE;
  const first = { ...turn("first-value-before-enrollment", phone, "What is The Network?"), receivedAt: initialAt };
  const ask = async (step: string, text: string) => {
    clock.advance(MINUTE);
    const request = turn(`first-value-${step}`, phone, text);
    const response = await post(request);
    expect(response.status).toBe(200);
    const value = await response.json();
    expect(await (await post(request)).json()).toEqual(value);
    return value;
  };
  const before = escaped;
  const info = await ask("before-enrollment", "What is The Network?");
  expect(info).toMatchObject({ reason: "onboarding_asked", memberId: null, accountEligible: false, replyKind: "reply" });
  expect(info.replies.join(" ")).toMatch(/things to do.*people to meet/i);
  expect(info.replies.at(-1)).toMatch(/join network/i);
  expect(info.replies.at(-1)).not.toMatch(/birthday|first name/i);
  expect(await service.accounts.personFor(phone)).toBeFalsy();
  expect(await ask("new", "join network")).toMatchObject({ outcome: "handled", reason: "onboarding_asked" });
  expect(await ask("join", "Casey, 30")).toMatchObject({ reason: "joined" });
  expect((await post(first)).status).toBe(409);
  const paused = await ask("early", "Any matches?");
  expect(paused).toMatchObject({ outcome: "handled", app: "ntwrk", delivery: "collected" });
  expect(paused.replies).toEqual([expect.stringMatching(/introductions.*paused/i)]);
  await ask("interest", "Friends, that's all");
  await ask("location", "I live in Greenpoint and like climbing.");
  await ask("time", "Tuesday after 6 pm");
  await ask("format", "One on one");
  const person = await service.accounts.personFor(phone);
  if (!person) throw new Error("Missing account after joining");
  const memberships = await service.people.memberships(person.id);
  const receipt = await ask("return", "join network");
  expect(receipt).toMatchObject({ outcome: "handled", app: "ntwrk", delivery: "collected" });
  expect(receipt.replies).toHaveLength(1);
  expect(receipt.replies[0]).toMatch(/already.*joined.*Network/i);
  expect(receipt.replies[0]).toMatch(/introductions.*paused/i);
  expect(receipt.replies[0]).toMatch(/anything fun/i);
  expect(receipt.replies[0]).not.toMatch(/Casey|friends[.]help|Greenpoint|climbing/i);
  for (const [key, question, answer] of [
    ["pause", "Is matching paused?", /introductions.*paused/i],
    ["spacing", "Any matches ?", /introductions.*paused/i],
    ["activate", "Is matching on The Network?", /introductions.*paused/i],
    ["product", "What is the network?", /The Network.*things to do.*people to meet/i],
    ["roster", "Who else has joined the network?", /member list.*private/i],
    ["status", "Any matches on The Network?", /introductions.*paused/i],
    ["alert", "Will you let me know when I have a match?", /introductions.*paused/i],
  ] as const) {
    const read = await ask(key, question);
    expect(read, question).toMatchObject({ outcome: "handled", app: "ntwrk", delivery: "collected" });
    expect(read.replies).toEqual([expect.stringMatching(answer)]);
    expect(read.replies[0]).not.toMatch(/slop[.]date|friends[.]help|Greenpoint|climbing|Casey|I.ll (ping|notify|text|let)|you.ll (get|hear)/i);
  }
  expect(await service.people.memberships(person.id)).toEqual(memberships);
  const savedQuestion = turn("verified-pause-change", phone, "Any matches?");
  expect((await post(savedQuestion)).status).toBe(200);
  const region = service.runtimeFor("ntwrk")!;
  const current = await service.people.getMembership(person.id, "ntwrk");
  if (!current) throw new Error("No active member to check");
  await region.scoped(tx => tx`update network.members set participation_state='paused' where app_id='ntwrk' and id=${current.memberId}`);
  expect((await post(savedQuestion)).status).toBe(409);
  const both = await ask("dual-pause", "Is matching paused?");
  expect(both.replies[0]).toMatch(/also paused here/i);
  expect(both.replies[0]).not.toMatch(/resume matching/i);
  await region.scoped(tx => tx`update network.members set participation_state='normal' where app_id='ntwrk' and id=${current.memberId}`);
  const earlier = await ask("inbox", "UPDATES");
  expect(earlier).toMatchObject({ outcome: "handled", delivery: "collected" });
  expect(earlier.replies.length).toBeGreaterThan(0);
  const url = "https://www.nycgovparks.org/events/2026/10/13/beginner-climbing";
  expect(await importPublicEvents(sql, clock, async () => Response.json([{
    guid: "9812", title: "Beginner climbing night", categories: "Climbing | All ages", location: "McCarren Park",
    coordinates: "40.7206,-73.9518", starttime: "2026-10-13T19:00:00", endtime: "2026-10-13T20:00:00", link: { url },
  }]))).toMatchObject({ published: true, events: 1 });
  const plan = await ask("solo", "Anything fun?");
  expect(plan).toMatchObject({ outcome: "handled", reason: "solo_events" });
  expect(plan.replies[0]).toContain("Beginner climbing night");
  expect(plan.replies[0]).toContain(url);
  expect(plan.replies[0]).not.toMatch(/booked|confirmed a partner/i);
  await ask("stop", "STOP");
  const stopped = await ask("after-stop", "join network");
  expect(stopped.replies.join(" ")).not.toMatch(/already.*joined|anything fun|Casey|Greenpoint/i);
  const afterStop = await ask("status-after-stop", "Any matches?");
  expect(afterStop.replies.join(" ")).not.toMatch(/introductions|your matches|Casey|Greenpoint/i);
  for (const [suffix, target] of [["1", "friends"], ["2", "network"]] as const) {
    const sender = "+1212555087" + suffix;
    const send = async (id: string, text: string) => {
      clock.advance(MINUTE);
      return (await post(turn(`pending-${suffix}-${id}`, sender, text))).json();
    };
    await send("join", `JOIN ${target}`);
    await send("age", "30");
    if (target === "friends") {
      const lookup = await send("about", "What is The Network?");
      expect(lookup.app).toBe("ntwrk");
      expect(lookup.replies.at(-1)).toMatch(/join network/i);
      expect(lookup.replies.at(-1)).not.toMatch(/birthday|first name/i);
    }
    const reply = await send("status", "Any matches?");
    expect(reply).toMatchObject({ app: target === "network" ? "ntwrk" : "friends", memberId: null });
    expect(await service.accounts.personFor(sender)).toBeFalsy();
    expect(await send("name", "Cameron")).toMatchObject({ reason: "joined" });
  }
  const declined = "+12125550873";
  await post(turn("decline-known-age", declined, "JOIN NETWORK, 12"));
  const followUp = await (await post(turn("decline-question", declined, "Any matches?"))).json();
  expect(followUp.replies.join(" ")).not.toMatch(/join network|to get started|introductions are on/i);
  expect(await service.accounts.personFor(declined)).toBeFalsy();
  expect(escaped).toBe(before);
});

test("signed solo concierge offers current public listings without recruiting another member", async () => {
  await server.stop(true);
  await service.close();
  await start(undefined, true);
  lineSends.length = 0;
  try {
    const adult = "+12125550157", teen = "+12125550158", senior = "+12125550159";
    for (const [phone, age] of [[adult, 20], [teen, 16], [senior, 60]] as const) {
      await service.accounts.invite(APPS.friendship, phone);
      const person = (await service.accounts.personFor(phone))!;
      const joined = await service.accounts.join(APPS.friendship, { e164: phone, personId: person.id }, {
        firstName: "Ari", age, homeCity: "nyc", neighborhood: "Greenpoint", interests: ["nature"],
        consent: { sms: true, wording: APPS.friendship.consent.text },
      });
      if (!joined.ok) throw new Error("Concierge fixture join failed");
      const member = joined.membership.memberId;
      await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, status, valid_from)
        values ('friendship', ${`${member}:available`}, ${member}, 'availability_pattern', 'Saturday afternoon', '{afternoon:Sat}', 'agent_private', 'said', 'confirmed', ${new Date(clock.now())})`;
    }

    const listing = (guid: string, title: string, categories: string, from: string, to: string, location = "McCarren Park", coordinates = "40.7206,-73.9518") => ({
      guid, title, categories, location, coordinates, starttime: from, endtime: to,
      link: { url: `https://www.nycgovparks.org/events/2026/10/10/one-solo-event-${guid}` },
    });
    const event = (id: string, title: string, tags: string, start = "14", end = "15") => listing(id, title, tags, `2026-10-10T${start}:00:00`, `2026-10-10T${end}:00:00`);
    const allAges = event("110", "Nature sketch walk at the festival with 40+ food trucks", "Nature | All ages");
    const ticketed = event("1150", "Nature talk 18+\nTickets available", "Nature | All ages");
    const guestAge = event("1151", "Walk with 21+ guests", "Nature | All ages");
    const officialAge = "Open to all ages and abilities.";
    const descriptionEvidence = { ...event("118", "Park fitness walk", "Fitness", "15", "16"),
      description: 'Join the park walk.&nbsp;' + officialAge + '&nbsp;Questions: 202-555-0199.' };
    const ambiguousAge = { ...event("119", "Workshop age question", "Nature"), description: "Is this event open to all ages?" };
    const restrictedAge = { ...event("120", "Restricted workshop", "Nature | All ages"),
      description: officialAge + " This session is adults only." };
    const supervisedAge = { ...event("121", "Supervised workshop", "Nature | All ages"),
      description: "A guardian must accompany anyone under eighteen." };
    const deniedAge = { ...event("122", "Restricted admission workshop", "Nature | All ages"),
      description: "This event is not open to all ages." };
    const ageFloor = { ...event("108", "Workshop with description age floor", "Nature", "13", "14"),
      description: "Admission is 21 and over." };
    const conflictingFloor = { ...event("123", "Workshop with age conflict", "Nature"),
      description: "Open to all ages. Must be 18 to participate." };
    const seniorClass = {
      ...listing("124", "Senior Cardio Sculpt", "Fitness | Seniors", "2026-10-10T14:00:00", "2026-10-10T15:00:00", "Chelsea Market", "40.7479,-74.0014"),
      description: "Participants must be 60+ to attend this class.",
    };
    const listings = [
      guestAge, ticketed, allAges, event("111", "Public art tour", "Arts"), event("112", "Garden history tour", "History"), event("113", "Public chess group", "Chess"),
      event("114", "Evening music 21+", "Music | All ages"), event("115", "Early garden tour", "Nature | All ages", "09", "10"),
      listing("116", "Weekday walk", "Nature | All ages", "2026-10-12T14:00:00", "2026-10-12T15:00:00"),
      listing("117", "Chelsea garden sketching", "Arts | All ages", "2026-10-10T14:00:00", "2026-10-10T15:00:00", "Chelsea Market", "40.7479,-74.0014"),
      descriptionEvidence, ambiguousAge, restrictedAge, supervisedAge, deniedAge, ageFloor, conflictingFloor, seniorClass,
    ];
    expect(await importPublicEvents(sql, clock, async input => {
      const url = new URL(input instanceof Request ? input.url : input);
      expect(url.searchParams.get("$select")?.split(",")).toContain("description");
      return Response.json(listings);
    })).toEqual({ published: true, events: 18 });
    const [matchingListing] = await readPublicEvents(sql, clock.now(), "nyc", "nyc-parks:118");
    expect(matchingListing).toMatchObject({ tags: ["fitness"] });
    expect(matchingListing).not.toHaveProperty("soloAllAges");
    const [matchingAgeFloor] = await readPublicEvents(sql, clock.now(), "nyc", "nyc-parks:108");
    expect(matchingAgeFloor).not.toHaveProperty("soloMinimumAge");

    await service.runtimeFor("friendship")!.deliver();
    const welcomes = new Map(lineSends.map(sent => [sent.to, sent.text]));
    expect(lineSends).toHaveLength(3);
    const adultWelcome = "Hi Ari, I'm friends.help's planner (an AI). Now and then I'll suggest a person or plan that seems worth your time, and you can always ask me for something. Optional: build your profile faster at https://friends.help/connect. Reply STOP anytime to opt out. To start: what would you like more of in your life right now?";
    expect(welcomes).toEqual(new Map([
      [adult, adultWelcome],
      [teen, "Hi Ari, I'm friends.help's planner (an AI). I can suggest public places and events now. For friendship introductions, we need your birthday (month, day and year) and must verify everyone's age. Reply STOP anytime to opt out. What are you into?"],
      [senior, adultWelcome],
    ]));
    const before = escaped;
    const request = (id: string, phone: string) => turn(id, phone, "Anything fun this weekend?", "friendship");
    const asked = request("adults-solo-events", adult);
    const response = await post(asked);
    expect(response.status).toBe(200);
    const accepted = await response.json();
    expect(accepted).toMatchObject({ outcome: "handled", app: publicAppId("friendship"), reason: "solo_events", replyKind: "reply" });
    const picks = accepted.replies[0].split("\n");
    expect(picks).toHaveLength(3);
    expect(picks[0]).toContain("Nature sketch walk");
    expect(picks[0]).toContain("Fits one of your interests");
    expect(picks[0]).toContain(allAges.link.url);
    expect(accepted.replies[0]).toContain(ticketed.link.url);
    expect(accepted.replies[0]).not.toContain(guestAge.link.url);
    const [queued] = await sql`select status from platform.outbound where id = ${accepted.replyIds[0]}`;
    expect(queued?.status).toBe("collected");
    expect(picks.join(" ")).not.toMatch(/21\+|Early garden tour|Weekday walk|Workshop with description age floor/);
    expect(await (await post(asked)).json()).toEqual(accepted);

    const teenResponse = await post(request("all-ages-solo-events", teen));
    expect(teenResponse.status).toBe(200);
    const teenAnswer = (await teenResponse.json()).replies[0];
    expect(teenAnswer.split("\n")).toHaveLength(3);
    expect(teenAnswer).toContain("Nature sketch walk");
    expect(teenAnswer).not.toContain(ticketed.link.url);
    expect(teenAnswer).not.toContain(guestAge.link.url);
    expect(teenAnswer).toContain(descriptionEvidence.link.url);
    expect(teenAnswer).not.toMatch(/Workshop age question|Restricted workshop|Supervised workshop|Restricted admission workshop|Workshop with age conflict|202-555-0199/);
    const areaRequest = "Anything fun near chelsea market this weekend?";
    const named = turn("area-solo-events", adult, areaRequest, "friendship");
    const namedResponse = await post(named);
    expect(namedResponse.status).toBe(200);
    const namedAnswer = await namedResponse.json();
    expect(namedAnswer).toMatchObject({ outcome: "handled", app: publicAppId("friendship"), reason: "solo_events" });
    expect(namedAnswer.replies[0]).toContain("Chelsea garden sketching");
    expect(namedAnswer.replies[0]).not.toContain(seniorClass.link.url);
    expect(namedAnswer.replies[0].split("\n")).toHaveLength(1);
    expect(await (await post(named)).json()).toEqual(namedAnswer);
    const seniorResponse = await post(turn("area-solo-events-at-age-floor", senior, areaRequest, "friendship"));
    expect(seniorResponse.status).toBe(200);
    expect((await seniorResponse.json()).replies[0]).toContain(seniorClass.link.url);
    const clarification = turn("unknown-solo-events", adult, "Find events near Moon Harbor this weekend?", "friendship");
    const unknownResponse = await post(clarification);
    expect(unknownResponse.status).toBe(200);
    const unknown = await unknownResponse.json();
    expect(unknown).toMatchObject({ outcome: "handled", app: publicAppId("friendship"), reason: "solo_events" });
    expect(unknown.replies[0]).toContain("Which NYC neighborhood should I use?");
    expect(unknown.replies[0]).not.toContain("Moon Harbor");
    expect(await sql`select id from network.requests where app_id='friendship'`).toHaveLength(0);
    expect(await sql`select id from network.opportunities where app_id='friendship'`).toHaveLength(0);

    clock.advance(MINUTE);
    expect(await importPublicEvents(sql, clock, async () => Response.json([]))).toEqual({ published: true, events: 0 });
    const previous = await post(asked);
    expect(previous.status).toBe(409);
    expect(await previous.json()).toEqual({ error: "turn_concierge_changed", retryable: false });
    const empty = await post(request("no-current-solo-events", adult));
    expect((await empty.json()).replies[0]).toContain("couldn't find any current NYC Parks listings");
    const compound = await post(turn("compound-solo-events", teen, "Anything fun near Chelsea Market but I'm 16.", "friendship"));
    expect(compound.status).toBe(200);
    expect((await compound.json()).reason).not.toBe("solo_events");
    for (const [scenario, description, teenAllowed] of [
      ["suggested-donation", officialAge + " Suggested donation $25+.", true],
      ["plant-count", officialAge + " Learn about 100+ native plant species.", true],
      ["minimum-to-participate", officialAge + " Must be at least 18 to participate.", false],
      ["all-ages-welcome-and-admission", "All ages welcome! Admission: $5 per person, all ages.", true],
      ["qualified-admission", "All ages welcome! Admission: $5 per person, all ages with a guardian.", false],
      ["ambiguous-age-question", "All ages welcome? Admission: $5 per person, all ages.", false],
      ["adult-only-welcome", "All ages welcome! This session is adults only.", false],
    ] as const) {
      clock.advance(MINUTE);
      expect(await importPublicEvents(sql, clock, async () => Response.json([{ ...descriptionEvidence, description }]))).toEqual({ published: true, events: 1 });
      for (const [ageGroup, phone, allowed] of [["adult", adult, true], ["teen", teen, teenAllowed]] as const) {
        const answer = await post(request(scenario + "-" + ageGroup, phone));
        expect(answer.status).toBe(200);
        const body = await answer.json();
        expect(body).toMatchObject({ reason: "solo_events", delivery: "collected" });
        expect(body.replies[0].includes(descriptionEvidence.link.url), `${scenario} ${ageGroup}`).toBe(allowed);
      }
    }
    expect(escaped).toBe(before);
    expect(lineSends).toHaveLength(welcomes.size);
  } finally {
    await server.stop(true);
    await service.close();
    await start();
  }
}, 60_000);

// spec/soloConcierge.md, "Story: Get ideas for my own time": a trip away takes precedence over home city.
test("signed solo concierge uses the trip city while the member is away", async () => {
  await server.stop(true);
  await service.close();
  await start(undefined, true);
  try {
    const visitor = "+12125550261", away = "+12125550262";
    const join = async (phone: string, homeCity: "nyc" | "chicago") => {
      await service.accounts.invite(APPS.friendship, phone);
      const person = (await service.accounts.personFor(phone))!;
      const joined = await service.accounts.join(APPS.friendship, { e164: phone, personId: person.id }, {
        firstName: "Ari", age: 20, homeCity, interests: ["nature"],
        consent: { sms: true, wording: APPS.friendship.consent.text },
      });
      if (!joined.ok) throw new Error("Concierge trip fixture join failed");
      return joined.membership.memberId;
    };
    const visitorId = await join(visitor, "chicago");
    const awayId = await join(away, "nyc");
    const trip = (member: string, city: string) => sql`insert into network.presence (app_id, member_id, city, type, from_at, to_at)
      values ('friendship', ${member}, ${city}, 'temporary', ${new Date("2026-10-09T04:00:00Z")}, ${new Date("2026-10-12T04:00:00Z")})`;
    await trip(visitorId, "nyc");
    await trip(awayId, "chicago");
    clock.advance(2 * MINUTE);
    expect(await importPublicEvents(sql, clock, async () => Response.json([{
      guid: "210", title: "Harbor nature walk", categories: "Nature | All ages", location: "Chelsea Market", coordinates: "40.7479,-74.0014",
      starttime: "2026-10-10T14:00:00", endtime: "2026-10-10T15:00:00",
      link: { url: "https://www.nycgovparks.org/events/2026/10/10/harbor-nature-walk-210" },
    }]))).toEqual({ published: true, events: 1 });
    const visiting = await (await post(turn("visiting-solo-events", visitor, "Anything fun this weekend?", "friendship"))).json();
    expect(visiting).toMatchObject({ outcome: "handled", app: publicAppId("friendship"), reason: "solo_events" });
    expect(visiting.replies[0]).toContain("Harbor nature walk");
    const awayAnswer = await (await post(turn("away-solo-events", away, "Anything fun this weekend?", "friendship"))).json();
    expect(awayAnswer).toMatchObject({ outcome: "handled", app: publicAppId("friendship"), reason: "solo_events" });
    expect(awayAnswer.replies[0]).not.toContain("Harbor nature walk");
    expect(awayAnswer.replies[0]).not.toContain("NYC Parks");

    const named = turn("visiting-named-solo-events", visitor, "Find events near Chelsea Market this weekend", "friendship");
    const namedResponse = await post(named);
    expect(namedResponse.status).toBe(200);
    expect((await namedResponse.json()).replies[0]).toContain("Harbor nature walk");
    await sql`delete from network.presence where app_id='friendship' and member_id=${visitorId} and type='temporary'`;
    const afterTrip = await post(named);
    expect(afterTrip.status).toBe(409);
    expect(await afterTrip.json()).toEqual({ error: "turn_concierge_changed", retryable: false });
  } finally {
    await server.stop(true);
    await service.close();
    await start();
  }
}, 60_000);

test("signed solo concierge fallback spot uses the city at the requested start", async () => {
  await server.stop(true);
  await service.close();
  await start(undefined, true);
  try {
    const later = "+12125550163", current = "+12125550164";
    const join = async (phone: string) => {
      await service.accounts.invite(APPS.friendship, phone);
      const person = (await service.accounts.personFor(phone))!;
      const joined = await service.accounts.join(APPS.friendship, { e164: phone, personId: person.id }, {
        firstName: "Ari", age: 20, homeCity: "nyc", interests: ["nature"],
        consent: { sms: true, wording: APPS.friendship.consent.text },
      });
      if (!joined.ok) throw new Error("Concierge fallback fixture join failed");
      return joined.membership.memberId;
    };
    const laterId = await join(later);
    const currentId = await join(current);
    const trip = (member: string, from: string, to: string) => sql`insert into network.presence (app_id, member_id, city, type, from_at, to_at)
      values ('friendship', ${member}, 'sf', 'temporary', ${new Date(from)}, ${new Date(to)})`;
    await trip(laterId, "2026-10-13T04:00:00Z", "2026-10-16T04:00:00Z");
    await trip(currentId, "2026-10-09T04:00:00Z", "2026-10-12T04:00:00Z");
    await sql`delete from network.public_events`;
    clock.advance(2 * MINUTE);
    const laterAnswer = await (await post(turn("later-solo-events", later, "Find events", "friendship"))).json();
    expect(laterAnswer).toMatchObject({ outcome: "handled", app: publicAppId("friendship"), reason: "solo_events" });
    expect(laterAnswer.replies[0]).toContain("NYC Parks");
    expect(laterAnswer.replies[0]).not.toContain("Ferry Building");
    const currentAnswer = await (await post(turn("current-solo-events", current, "Find events", "friendship"))).json();
    expect(currentAnswer).toMatchObject({ outcome: "handled", app: publicAppId("friendship"), reason: "solo_events" });
    expect(currentAnswer.replies[0]).not.toContain("NYC Parks");
    expect(currentAnswer.replies[0]).toContain("public spot to drop into");

    const first = ALL_SEED_VENUES.find(venue => venue.city === "sf" && currentAnswer.replies[0].includes(venue.name));
    if (!first) throw new Error("Expected a San Francisco fallback venue");
    try {
      await upsertVenue(sql, { ...first, status: "suspect_closed", closureReports: 1 });
      await upsertVenue(sql, { ...first, id: "sf-no-hours", name: "Unverified Cafe", hours: [] });
      const next = await post(turn("next-solo-events", current, "Find events", "friendship"));
      expect(next.status).toBe(200);
      const reply = (await next.json()).replies[0];
      expect(reply).toContain("public spot to drop into");
      expect(reply).not.toContain(first.name);
      expect(reply).not.toContain("Unverified Cafe");
    } finally {
      await sql`delete from platform.venues where id in (${first.id}, 'sf-no-hours')`;
    }

    const outsideTrip = await post(turn("future-trip-named-solo-events", later, "Find events near SoMa today", "friendship"));
    expect(outsideTrip.status).toBe(200);
    expect((await outsideTrip.json()).replies[0]).toBe("Which NYC neighborhood should I use? Ask again with the neighborhood name.");
    const unknownPlace = await post(turn("current-trip-unknown-solo-events", current, "Find events near Moon Harbor today", "friendship"));
    expect(unknownPlace.status).toBe(200);
    expect((await unknownPlace.json()).replies[0]).toBe("Which San Francisco neighborhood should I use? Ask again with the neighborhood name.");
  } finally {
    await server.stop(true);
    await service.close();
    await start();
  }
}, 60_000);

test("signed solo concierge verifies linked venues across a minute boundary and skips a confirmed closure", async () => {
  const calls: string[] = [];
  const anchor = ALL_SEED_VENUES.find(venue => venue.id === "sf-sightglass-soma")!;
  const hours = Array.from({ length: 7 }, (_, weekday) => ({ weekday, openMin: 0, closeMin: 1440 }));
  await server.stop(true);
  await service.close();
  await start(undefined, true, async input => {
    const path = new URL(input.toString()).pathname;
    calls.push(path);
    if (path === "/v1/places/fixture-closed") return Response.json({ businessStatus: "CLOSED_TEMPORARILY" });
    if (path === "/v1/places/fixture-open") {
      clock.advance(MINUTE);
      return Response.json({ businessStatus: "OPERATIONAL",
        currentOpeningHours: { periods: hours.map(({ weekday }) => ({ open: { day: weekday, hour: 0 }, close: { day: weekday, hour: 23, minute: 59 } })) },
      });
    }
    throw new Error("Unexpected venue provider route");
  });
  try {
    await upsertVenue(sql, { ...anchor, id: "fixture-closed", name: "Fixture Closed Cafe", hours,
      googlePlaceId: "fixture-closed", lastVerifiedAt: clock.now() - 2 * DAY });
    await upsertVenue(sql, { ...anchor, id: "fixture-local-open", name: "Fixture Local Cafe", address: "Local venue address",
      hours: [], wheelchairAccessible: false, googlePlaceId: "fixture-open", lastVerifiedAt: clock.now() - 3 * DAY });
    const phone = "+16465550166";
    await service.accounts.invite(APPS.friendship, phone);
    const person = (await service.accounts.personFor(phone))!;
    const joined = await service.accounts.join(APPS.friendship, { e164: phone, personId: person.id }, {
      firstName: "Ari", age: 25, homeCity: "nyc", consent: { sms: true, wording: APPS.friendship.consent.text },
    });
    if (!joined.ok) throw new Error("Concierge provider fixture join failed");
    await sql`insert into network.presence (app_id, member_id, city, type, from_at, to_at)
      values ('friendship', ${joined.membership.memberId}, 'sf', 'temporary', ${new Date(clock.now() - DAY)}, ${new Date(clock.now() + DAY)})`;
    const input = turn("solo-provider-fallback", phone, "Find events near SoMa today", "friendship");
    const response = await post(input);
    expect(response.status).toBe(200);
    const reply = await response.json();
    expect(reply).toMatchObject({ outcome: "handled", app: publicAppId("friendship"), reason: "solo_events" });
    expect(calls).toContain("/v1/places/fixture-closed");
    expect(calls).toContain("/v1/places/fixture-open");
    expect(calls).toHaveLength(2);
    expect(reply.replies[0]).toContain("Fixture Local Cafe");
    expect(reply.replies[0]).not.toContain("Fixture Closed Cafe");
    const catalog = await sql`select id, name, address, hours from platform.venues where google_place_id='fixture-open'`;
    expect(catalog).toEqual([{ id: "fixture-local-open", name: "Fixture Local Cafe", address: "Local venue address", hours: [] }]);
    expect(await sql`select status from platform.venues where id='fixture-closed'`).toEqual([{ status: "closed_temporary" }]);
    const entries = await sql`select provider, payload from platform.venue_api_cache where city='sf'`;
    expect(entries).toContainEqual({ provider: "venue_open_check", payload: [] });
    const callCount = calls.length;
    expect(await (await post(input)).json()).toEqual(reply);
    expect(calls).toHaveLength(callCount);
    expect(await service.setMemberRedLines("friendship", person.id, service.accounts.phoneHash(phone), {
      redLines: ["wheelchair needed"],
    })).toMatchObject({ ok: true });
    const revised = await post(input);
    expect(revised.status).toBe(409);
    expect(await revised.json()).toEqual({ error: "turn_concierge_changed", retryable: false });
  } finally {
    await sql`delete from platform.venue_api_cache where city='sf' and cache_key like 'venue-open:%fixture-local-open%'`;
    await sql`delete from platform.venues where id in ('fixture-closed', 'fixture-local-open')`;
    await server.stop(true);
    await service.close();
    await start();
  }
}, 120_000);

const prospectApi = (path: string, body: unknown, cookie?: string) => fetchWithHost(new URL(path, server.url), {
  method: "POST",
  headers: { host: "localhost:5104", "content-type": "application/json", ...(cookie ? { cookie } : {}) },
  body: JSON.stringify(body),
});

async function prospectMemberSession(phone: string): Promise<string> {
  expect((await prospectApi("/api/auth/otp/start", { phone })).status).toBe(200);
  const login = await prospectApi("/api/auth/otp/verify", { phone, code });
  expect(login.status).toBe(200);
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  expect((await prospectApi("/api/join", { firstName: "Ari", age: 29, consent: { sms: true, wording: APPS.friendship.consent.text } }, cookie)).status).toBe(200);
  return cookie;
}

async function seedPhoneProspect(phone: string, alias: string) {
  const prospect = {
    city: "nyc", sourcePlatform: "hinge", assignedPersonaId: "nyc-f",
    dedupeHash: await computeProspectHmacHash("synthetic-prospect-dedupe-test-key", "hinge:" + alias),
    phoneHash: service.accounts.phoneHash(phone),
    firstName: "Cached contact", statedAge: 29, facets: { interest: "coffee" }, expiresAt: clock.now() + DAY,
  } as const;
  expect(await service.meetup.upsertExternalProspect("love", prospect)).toMatchObject({ ok: true });
  return prospect;
}

test("signed self-age correction purges linked external prospect data (spec/externalMatchmaker.md)", async () => {
  const phone = "+14155550173";
  const otherPhone = "+14155550174";
  await prospectMemberSession(phone);
  await prospectMemberSession(otherPhone);
  const prospect = await seedPhoneProspect(phone, "signed-age-correction");
  const other = await seedPhoneProspect(otherPhone, "quoted-age-control");
  const before = escaped;

  clock.advance(MINUTE);
  expect((await post(turn("prospect-age-quoted", otherPhone, 'She said, "I’m 17."', "friendship"))).status).toBe(200);
  expect((await post(turn("prospect-age-corrected", phone, "I’m 17 years old.", "friendship"))).status).toBe(200);

  const stored = await sql`select dedupe_hash, first_name from platform.external_prospects
    where dedupe_hash in (${prospect.dedupeHash}, ${other.dedupeHash}) order by dedupe_hash`;
  const tombstones = await sql`select dedupe_hash, phone_hash, reason, permanent, suppress_until
    from platform.external_prospect_suppressions where dedupe_hash in (${prospect.dedupeHash}, ${other.dedupeHash})`;
  expect({
    ages: await Promise.all([phone, otherPhone].map(async number => service.accounts.lowestAge(number, await service.accounts.personFor(number)))),
    stored,
    tombstones,
    outbound: escaped - before,
  }).toEqual({
    ages: [17, 29],
    stored: [{ dedupe_hash: other.dedupeHash, first_name: "Cached contact" }],
    tombstones: [{ dedupe_hash: prospect.dedupeHash, phone_hash: prospect.phoneHash, reason: "underage", permanent: true, suppress_until: null }],
    outbound: 0,
  });
  expect(await service.meetup.upsertExternalProspect("love", { ...prospect, phoneHash: null })).toEqual({ ok: false, reason: "suppressed" });
  expect(await service.meetup.isPhoneHashSuppressed(prospect.phoneHash)).toBe(true);
  expect(await service.meetup.isPhoneHashSuppressed(other.phoneHash)).toBe(false);
}, 60_000);

test.each([
  { operation: "signed STOP", phone: "+12125550241", reason: "stopped" },
  { operation: "account erasure", phone: "+12125550242", reason: "deletion_requested" },
  { operation: "unbound signed STOP", phone: "+12125550243", reason: "stopped" },
] as const)("$operation removes bound prospect data and keeps cross-schema suppression (spec/externalMatchmaker.md)", async ({ operation, phone, reason }) => {
  const cookie = operation !== "unbound signed STOP" ? await prospectMemberSession(phone) : undefined;
  const prospect = await seedPhoneProspect(phone, operation);
  const { phoneHash, dedupeHash } = prospect;
  expect(await sql`select first_name from platform.external_prospects where dedupe_hash = ${dedupeHash}`).toEqual([{ first_name: "Cached contact" }]);
  clock.advance(MINUTE);

  if (operation !== "account erasure") {
    const id = operation === "signed STOP" ? "external-prospect-stop" : "external-prospect-stop-unbound";
    const response = await post(turn(id, phone, "STOP", "friendship"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ consent: { state: "opted_out", app: null, scope: "all" } });
  } else {
    expect((await prospectApi("/api/me/delete", { scope: "all" }, cookie)).status).toBe(200);
  }

  expect(await sql`select id from platform.external_prospects where dedupe_hash = ${dedupeHash}`).toHaveLength(0);
  expect(await sql`select dedupe_hash, phone_hash, reason, permanent, suppress_until from platform.external_prospect_suppressions
    where dedupe_hash = ${dedupeHash}`).toEqual([
    { dedupe_hash: dedupeHash, phone_hash: phoneHash, reason, permanent: true, suppress_until: null },
  ]);
  expect(await service.meetup.upsertExternalProspect("love", { ...prospect, phoneHash: null })).toEqual({ ok: false, reason: "suppressed" });
  expect(await service.meetup.isPhoneHashSuppressed(phoneHash)).toBe(true);
}, 60_000);

test("app leave keeps the phone-bound prospect in its own scope", async () => {
  const phone = "+12125550244";
  const cookie = await prospectMemberSession(phone);
  const { dedupeHash, phoneHash } = await seedPhoneProspect(phone, "app-leave");
  expect((await prospectApi("/api/me/delete", { scope: "app" }, cookie)).status).toBe(200);
  expect(await sql`select first_name from platform.external_prospects where dedupe_hash = ${dedupeHash}`)
    .toEqual([{ first_name: "Cached contact" }]);
  expect(await service.meetup.isPhoneHashSuppressed(phoneHash)).toBe(false);
}, 60_000);

test("a delayed signed STOP purges only earlier prospects and preserves a later carrier START", async () => {
  const phone = "+12125550245";
  await prospectMemberSession(phone);
  const earlier = await seedPhoneProspect(phone, "before-stop");
  const secondAlias = await seedPhoneProspect(phone, "same-phone-before-stop");
  clock.advance(MINUTE);
  const receivedAt = clock.now();
  clock.advance(MINUTE);
  const start = await post(turn("prospect-newer-start", phone, "START", "friendship"));
  expect(start.status).toBe(200);
  expect(await start.json()).toMatchObject({ consent: { state: "opted_in", app: publicAppId("friendship"), scope: "app" } });
  const later = await seedPhoneProspect(phone, "after-stop");

  const stop = await post({ ...turn("prospect-delayed-stop", phone, "STOP", "friendship"), receivedAt });
  expect(stop.status).toBe(200);
  expect(await service.accounts.optedIn("friendship", phone)).toBe(true);
  expect(await sql`select at from platform.consent_events where e164 = ${phone} and app_id is null`).toEqual([{ at: new Date(receivedAt) }]);
  expect(await sql`select dedupe_hash from platform.external_prospects where phone_hash = ${earlier.phoneHash}`)
    .toEqual([{ dedupe_hash: later.dedupeHash }]);
  expect(await sql`select dedupe_hash from platform.external_prospect_suppressions
    where phone_hash = ${earlier.phoneHash} and permanent order by dedupe_hash`)
    .toEqual([earlier.dedupeHash, secondAlias.dedupeHash].sort().map(dedupe_hash => ({ dedupe_hash })));
}, 60_000);

test("a delayed signed STOP retains a prospect whose current verified binding postdates the receipt", async () => {
  const phone = "+12125550246";
  const { dedupeHash, phoneHash } = await seedPhoneProspect(phone, "unknown-owner-at-receipt");
  const receivedAt = clock.now();
  clock.advance(MINUTE);
  await prospectMemberSession(phone);
  const stop = await post({ ...turn("prospect-older-than-binding", phone, "STOP", "friendship"), receivedAt });
  expect(stop.status).toBe(200);
  expect(await stop.json()).toMatchObject({ consent: { state: "opted_out", app: null, scope: "all" } });
  expect(await sql`select first_name from platform.external_prospects where dedupe_hash = ${dedupeHash}`)
    .toEqual([{ first_name: "Cached contact" }]);
  expect(await service.meetup.isPhoneHashSuppressed(phoneHash)).toBe(false);
}, 60_000);

test("canonical membership STOP is collected atomically and cannot drain to a provider on restart",async()=>{
  const phone="+12125550121";
  const call=async(path:string,body:unknown,cookie?:string)=>fetchWithHost(new URL(path,server.url),{method:"POST",headers:{host:"localhost:5102","content-type":"application/json",...(cookie?{cookie}:{})},body:JSON.stringify(body)});
  expect((await call("/api/auth/otp/start",{phone})).status).toBe(200);
  const login=await call("/api/auth/otp/verify",{phone,code});expect(login.status).toBe(200);
  const cookie=login.headers.get("set-cookie")!.split(";")[0]!;
  expect((await call("/api/join",{firstName:"Ari",age:29,consent:{sms:true,wording:APPS.love.consent.text}},cookie)).status).toBe(200);
  const [member]=await sql`select m.id from network.members m join platform.phone_identities ph on ph.person_id=m.person_id where m.app_id='love' and ph.e164=${phone}`;
  expect(member?.id).toBeDefined();
  const other=turn("other-app-help",phone,"HELP","friendship");
  expect((await post(other)).status).toBe(200);
  const before=escaped;
  const input=turn("member-stop",phone,"STOP","love"), response=await post(input);expect(response.status).toBe(200);
  const body=await response.json() as any;expect(body.replies.length).toBe(1);expect(body.accountEligible).toBe(false);expect(body.consent.scope).toBe("all");expect(body.consent.app).toBeNull();
  expect(await service.accounts.optedIn("love",phone)).toBe(false);
  const rows=await sql`select status,inbound_id from network.messages where app_id='love' and inbound_id='msg:blooio:member-stop'`;
  expect(rows.length).toBe(1);expect(rows[0].status).toBe("collected");
  expect(await sql`select status,line from platform.outbound where id=${body.replyIds[0]}`).toEqual([{status:"collected",line:"dry-run"}]);
  const ack:TurnReceiptRequest={channel:input.channel,messageId:input.messageId,replyIds:body.replyIds,outcome:"unknown",providerMessageIds:[],historyRecorded:false};
  expect((await receipt({...ack,replyIds:["unrelated-output"]})).status).toBe(409);
  const unknown=await receipt(ack);expect(unknown.status).toBe(200);expect(await unknown.json()).toEqual({ok:true,replayed:false});
  expect((await sql`select status from network.messages where inbound_id='msg:blooio:member-stop'`)[0].status).toBe("send_unknown");
  const accepted={...ack,outcome:"accepted" as const,providerMessageIds:["synthetic-provider-receipt"]};
  expect((await receipt(accepted)).status).toBe(200);
  expect((await sql`select status from network.messages where inbound_id='msg:blooio:member-stop'`)[0].status).toBe("sent");
  expect(await (await receipt(accepted)).json()).toEqual({ok:true,replayed:true});
  expect((await receipt({...accepted,providerMessageIds:["altered-receipt"]})).status).toBe(409);
  expect(escaped).toBe(before);
  await server.stop(true);await service.close();await start();expect(await (await post(input)).json()).toEqual(body);expect(escaped).toBe(before);
  // The canonical public leave path seals prior personal reply payloads, while STOP remains in force.
  expect((await call("/api/me/delete",{scope:"app"},cookie)).status).toBe(200);
  expect((await post(input)).status).toBe(409);
  const [erased]=await sql`select response,replies,receipt,sender_hash,member_id,app_id from platform.inbound where id='msg:blooio:member-stop'`;
  expect(erased.response).toBeNull();expect(erased.replies).toEqual([]);expect(erased.receipt).toBeNull();expect(erased.sender_hash).toBeNull();expect(erased.member_id).toBeNull();expect(erased.app_id).toBeNull();
  const [retained]=await sql`select response,replies,app_id from platform.inbound where id='msg:blooio:other-app-help'`;
  expect(retained.app_id).toBe("friendship");expect(retained.response.outcome).toBe("handled");expect(retained.replies.length).toBe(1);
  expect(await service.accounts.optedIn("love",phone)).toBe(false);
  await server.stop(true);await service.close();await start();expect((await post(input)).status).toBe(409);expect(escaped).toBe(before);
},60_000);

const joinFriendshipByText = async (phone: string, prefix: string) => {
  expect((await post(turn(`${prefix}-start`, phone, "friends.help", "friendship"))).status).toBe(200);
  const join = turn(`${prefix}-profile`, phone, "Noa, 29", "friendship");
  const joined = await (await post(join)).json() as any;
  expect(joined).toMatchObject({outcome: "handled", reason: "joined", replyKind: "reply"});
  let n = 0;
  for (const text of ["I enjoy hiking and cooking", "Saturday afternoons work for me", "Small groups are good"]) {
    clock.advance(MINUTE); expect((await post(turn(`${prefix}-onboard-${++n}`, phone, text, "friendship"))).status).toBe(200);
  }
  return {join, joined};
};

test("English receiving opt-out respects authored scope", async () => {
  const cases = [
    { key: "after", text: "Please stop receiving these messages after 10 pm.", stopped: false, hours: [22, 8] },
    { key: "before", text: "Stop getting notifications before 7 am.", stopped: false, hours: [21, 7] },
    { key: "for-now", text: "Please stop receiving these messages for now.", stopped: false },
    { key: "for-now-first", text: "For now, please stop receiving these messages.", stopped: false },
    { key: "for-now-comma", text: "Please stop receiving these messages, for now.", stopped: false },
    { key: "clock-comma", text: "Please stop receiving these messages, after 10 pm.", stopped: false, hours: [22, 8] },
    { key: "we-for-now", text: "We want to stop receiving these messages for now.", stopped: false },
    { key: "reported", text: "My roommate wanted me to stop receiving these messages.", stopped: false },
    { key: "reported-article", text: "The roommate wanted me to stop receiving these messages.", stopped: false },
    { key: "different-service", text: "My banking app wants me to stop receiving these messages.", stopped: false },
    { key: "unbounded", text: "Please stop receiving these messages.", stopped: true },
    { key: "service", text: "Your bot needs to stop texting me.", stopped: true },
    { key: "clock-stop", text: "Please stop receiving these messages after 10 pm. STOP.", stopped: true },
    { key: "clock-baja", text: "Please stop receiving these messages after 10 pm. BAJA.", stopped: true },
    { key: "clock-stop-courtesy", text: "Please stop receiving these messages after 10 pm. STOP, please.", stopped: true },
    { key: "clock-courtesy-question", text: "Please stop receiving these messages after 10 pm. STOP, please?", stopped: false, hours: [22, 8] },
    { key: "clock-reported-spanish-scope", text: "Please stop receiving these messages after 10 pm. Mi amigo dijo, no me escriba por ahora.", stopped: false, hours: [22, 8] },
    { key: "temporary-stop", text: "Please stop receiving these messages for now. STOP.", stopped: true },
    { key: "report-stop", text: "My roommate wanted me to stop receiving these messages. STOP.", stopped: true },
    { key: "report-question", text: "My roommate wanted me to stop receiving these messages. STOP?", stopped: false },
    { key: "clock-reported-stop", text: "Please stop receiving these messages after 10 pm. My roommate wanted me to say, STOP.", stopped: false },
    { key: "clock-quoted", text: "“Please stop receiving these messages after 10 pm. STOP.”", stopped: false },
    { key: "clock-single-quoted", text: "'Please stop receiving these messages after 10 pm. STOP.'", stopped: false },
    { key: "receiving-question", text: "Please stop receiving these messages, will you?", stopped: false },
  ];
  const readHours = async (app: "friendship" | "love", memberId: string): Promise<number[]> => {
    const [row] = await sql<{ hours: number[] }[]>`select prefs->'quietHours' as hours from network.members where app_id=${app} and id=${memberId}`;
    return row?.hours ?? [];
  };
  const actual = [];
  for (const [index, input] of cases.entries()) {
    const phone = `+165055501${40 + index}`;
    const enroll = async (app: "friendship" | "love") => {
      const joined = await service.accounts.join(APPS[app], { e164: phone, personId: null }, {
        firstName: "Noa", age: 29, homeCity: "nyc", consent: { sms: true, wording: APPS[app].consent.text },
      });
      if (!joined.ok) throw new Error("Fixture enrollment was refused");
      return joined.membership.memberId;
    };
    const friendship = await enroll("friendship");
    const love = await enroll("love");
    clock.advance(MINUTE);
    expect((await post(turn(`receiving-${input.key}-initial`, phone, "Quiet hours 9 pm to 8 am", "friendship"))).status).toBe(200);
    expect(await readHours("friendship", friendship)).toEqual([21, 8]);
    const loveBefore = await readHours("love", love);

    clock.advance(MINUTE);
    const before = escaped;
    const request = turn(`receiving-${input.key}`, phone, input.text, "friendship");
    const response = await post(request);
    expect(response.status).toBe(200);
    const result: unknown = await response.json();
    if (input.hours) {
      expect.soft(result, input.key).toMatchObject({ outcome: "handled", reason: "participation_controls",
        replies: [`Quiet hours are ${input.hours[0]}:00 to 0${input.hours[1]}:00 local time for this app.`] });
    }
    if (input.stopped) {
      expect.soft(result, input.key).toMatchObject({ outcome: "handled", replyKind: "compliance",
        replies: [APPS.friendship.brand.stop], consent: { state: "opted_out", scope: "all", app: null } });
      expect(await (await post(request)).json()).toEqual(result);
    }
    const consents = await sql`select app_id from platform.consent_events where e164=${phone} and state='opted_out'`;
    actual.push({ key: input.key, consents: Array.from(consents),
      friendshipOptedIn: await service.accounts.optedIn("friendship", phone),
      loveOptedIn: await service.accounts.optedIn("love", phone), hours: await readHours("friendship", friendship) });
    expect(await readHours("love", love)).toEqual(loveBefore);
    expect(escaped).toBe(before);
  }
  expect(actual).toEqual(cases.map(({ key, stopped, hours }) => ({
    key, consents: stopped ? [{ app_id: null }] : [], friendshipOptedIn: !stopped, loveOptedIn: !stopped, hours: hours ?? [21, 8],
  })));
}, 60_000);

test.each([
  { key: "formal-mande", text: "No me mande mensajes.", stopped: true },
  { key: "formal-escriba", text: "No me escriba más.", stopped: true },
  { key: "formal-deje", text: "Por favor, deje de enviarme mensajes.", stopped: true },
  { key: "negated-no", text: "No deje de escribirme.", stopped: false },
  { key: "negated-nunca", text: "Nunca deje de escribirme.", stopped: false },
  { key: "negated-jamas", text: "Jamás deje de escribirme.", stopped: false },
  { key: "en-clock", text: "Don't text me after 10 pm.", stopped: false, hours: [22, 8] },
  { key: "es-clock", text: "No me mande mensajes después de las 10 pm.", stopped: false, hours: [22, 8] },
  { key: "es-before", text: "No me escriba antes de las 07:30.", stopped: false, hours: [21, 7.5] },
  { key: "es-before-one", text: "No me mande mensajes antes de la 1 pm.", stopped: false, hours: [21, 13] },
  { key: "es-more-messages", text: "No me mande más mensajes después de las 10 pm.", stopped: false, hours: [22, 8] },
  { key: "receiving-clock", text: "Quiero dejar de recibir mensajes después de las 10 pm.", stopped: false, hours: [22, 8] },
  { key: "receiving-before-one", text: "No quiero recibir más mensajes antes de la 1 pm.", stopped: false, hours: [21, 13] },
  { key: "receiving-temporary", text: "Quiero dejar de recibir mensajes por ahora.", stopped: false },
  { key: "receiving-unbounded", text: "No quiero recibir más mensajes.", stopped: true },
  { key: "receiving-negated", text: "No quiero dejar de recibir mensajes.", stopped: false },
  { key: "es-temporary", text: "No me mande mensajes por ahora.", stopped: false },
  { key: "es-temporary-first", text: "Por ahora, no me mande mensajes.", stopped: false },
  { key: "es-ambiguous-clock", text: "No me mande mensajes después de las 10.", stopped: false },
  { key: "es-clock-stop", text: "No me escriba antes de las 07:30. STOP.", stopped: true },
  { key: "es-temporary-stop", text: "No me mande mensajes por ahora. STOP.", stopped: true },
  { key: "es-later-baja", text: "No me escriba antes de las 07:30. BAJA.", stopped: true },
  { key: "es-later-formal", text: "No me mande mensajes por ahora. No me escriba más.", stopped: true },
  { key: "es-quoted", text: "«No me mande mensajes después de las 10 pm. STOP.»", stopped: false },
  { key: "es-single-quoted", text: "‘No me escriba antes de las 07:30. STOP.’", stopped: false },
  { key: "es-later-question", text: "No me escriba antes de las 07:30. STOP?", stopped: false, hours: [21, 7.5] },
  { key: "es-reported-stop", text: "No me escriba antes de las 07:30. Mi amigo dijo, STOP.", stopped: false, hours: [21, 7.5] },
  { key: "es-conditional-stop", text: "No me escriba antes de las 07:30. Si quiero cancelar, diré, STOP.", stopped: false },
  { key: "es-only-today", text: "Solo hoy, no me escriba antes de las 07:30.", stopped: false },
  { key: "es-only-today-later", text: "No me escriba antes de las 07:30, solo hoy.", stopped: false },
  { key: "es-two-bounds", text: "No me escriba antes de las 07:30, y después de las 22:00.", stopped: false, hours: [22, 7.5] },
].map((input, index) => ({ ...input, phone: `+161755501${40 + index}` })))("Spanish formal signed opt-out respects authored scope ($key)", async input => {
  const { phone, stopped } = input;
  const readHours = async (app: "friendship" | "love", memberId: string): Promise<number[]> => {
    const [row] = await sql<{ hours: number[] }[]>`select prefs->'quietHours' as hours from network.members where app_id=${app} and id=${memberId}`;
    return row?.hours ?? [];
  };
  const enroll = async (app: "friendship" | "love") => {
    const joined = await service.accounts.join(APPS[app], { e164: phone, personId: null }, {
      firstName: "Noa", age: 29, homeCity: "nyc", consent: { sms: true, wording: APPS[app].consent.text },
    });
    if (!joined.ok) throw new Error("Fixture enrollment was refused");
    return joined.membership.memberId;
  };
  const friendship = await enroll("friendship");
  const love = await enroll("love");
  clock.advance(MINUTE);
  expect((await post(turn(`spanish-${input.key}-initial`, phone, "Quiet hours 9 pm to 8 am", "friendship"))).status).toBe(200);
  expect(await readHours("friendship", friendship)).toEqual([21, 8]);
  const loveBefore = await readHours("love", love);

  clock.advance(MINUTE);
  const before = escaped;
  const request = turn(`spanish-${input.key}`, phone, input.text, "friendship");
  const response = await post(request);
  expect(response.status).toBe(200);
  const result: unknown = await response.json();
  if (input.stopped) {
    expect.soft(result, input.key).toMatchObject({ outcome: "handled", replyKind: "compliance",
      replies: [APPS.friendship.brand.stop], consent: { state: "opted_out", scope: "all", app: null } });
    expect(await (await post(request)).json()).toEqual(result);
  }
  const consents = await sql`select app_id from platform.consent_events where e164=${phone} and state='opted_out'`;
  expect(Array.from(consents)).toEqual(stopped ? [{ app_id: null }] : []);
  expect(await service.accounts.optedIn("friendship", phone)).toBe(!stopped);
  expect(await service.accounts.optedIn("love", phone)).toBe(!stopped);
  expect(await readHours("friendship", friendship)).toEqual(input.hours ?? [21, 8]);
  expect(await readHours("love", love)).toEqual(loveBefore);
  expect(escaped).toBe(before);
}, 60_000);

test("a signed replay answers with current consent and context, and dry-run collected replies join the thread history", async () => {
  const phone = "+12125550174", before = escaped;
  const {join, joined} = await joinFriendshipByText(phone, "replay");
  const history = await sql`select id,status,line from platform.outbound where id in ${sql(joined.replyIds as string[])}`;
  expect(history.length).toBeGreaterThan(0);
  expect(history.every(row => row.status === "collected" && row.line === "dry-run")).toBe(true);
  const chat = turn("replay-open", phone, "Tell me something about the weather", "friendship");
  const open = await (await post(chat)).json() as any;
  expect(open).toMatchObject({outcome: "open", app: publicAppId("friendship"), context: {state: "open"}});
  await service.runtimes.get("friendship:nyc")!.scoped(tx => tx`update network.members set participation_state='quiet' where app_id='friendship' and id=${open.memberId}`);
  const changed = await post(chat);
  expect(changed.status).toBe(200);
  expect(await changed.json()).toEqual({...open, context: {...open.context, state: "busy"}});
  const stop = turn("replay-stop", phone, "STOP", "friendship");
  const stopped = await (await post(stop)).json() as any;
  expect(stopped).toMatchObject({outcome: "handled", replyKind: "compliance"});
  const lateJoin = await post(join);
  expect(lateJoin.status).toBe(409);
  expect(await lateJoin.json()).toEqual({error: "turn_context_changed", retryable: false});
  expect((await post(chat)).status).toBe(409);
  expect(await (await post(stop)).json()).toEqual(stopped);
  expect(escaped).toBe(before);
}, 60_000);

test("a member with more than fifty shareable facts gets the newest fifty in the open context", async () => {
  const phone = "+12125550175";
  const {joined} = await joinFriendshipByText(phone, "facets");
  const member = joined.memberId as string;
  for (let i = 0; i < 55; i++) {
    await service.runtimeFor("friendship")!.scoped(tx => tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, status, valid_from)
      values ('friendship', ${`${member}:many-${i}`}, ${member}, 'interest', ${`Shared interest number ${i}`}, '{}', 'shareable', 'said', 'confirmed', ${new Date(clock.now() - (60 - i) * MINUTE)})`);
  }
  await service.runtimeFor("friendship")!.scoped(tx => tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, status, valid_from)
    values ('friendship', ${`${member}:long`}, ${member}, 'interest', ${"x".repeat(301)}, '{}', 'shareable', 'said', 'confirmed', ${new Date(clock.now() - MINUTE)})`);
  const open = await (await post(turn("facets-open", phone, "Tell me something about the weather", "friendship"))).json() as any;
  expect(open).toMatchObject({outcome: "open", app: publicAppId("friendship"), memberId: member});
  expect(open.context.facets).toHaveLength(50);
  expect(open.context.facets).toContain("Shared interest number 54");
  expect(open.context.facets).not.toContain("Shared interest number 0");
  expect(open.context.facets.every((fact: string) => fact.length <= 300)).toBe(true);
}, 60_000);

test("a member whose context is withheld gets the fixed handled reply, never silence", async () => {
  const phone = "+12125550177", before = escaped;
  const {joined} = await joinFriendshipByText(phone, "withheld");
  const member = joined.memberId as string;
  await service.runtimeFor("friendship")!.scoped(tx => tx`update network.members set name='noa@example.com' where app_id='friendship' and id=${member}`);
  const answer = await post(turn("withheld-open", phone, "Tell me something about the weather", "friendship"));
  expect(answer.status).toBe(200);
  const body = await answer.json() as any;
  expect(body).toMatchObject({outcome: "handled", app: publicAppId("friendship"), memberId: member, reason: "context_unavailable", replyKind: "reply",
    replies: [CONTEXT_UNAVAILABLE_REPLY]});
  expect(await sql`select status,line from platform.outbound where id=${body.replyIds[0]}`).toEqual([{status: "collected", line: "dry-run"}]);
  expect(escaped).toBe(before);
}, 60_000);

test("a replayed open turn whose context became unavailable answers the fixed reply and keeps that answer", async () => {
  const phone = "+12125550182", before = escaped;
  const {joined} = await joinFriendshipByText(phone, "replay-withheld");
  const member = joined.memberId as string;
  const chat = turn("replay-withheld-open", phone, "Tell me something about the weather", "friendship");
  const open = await (await post(chat)).json() as any;
  expect(open).toMatchObject({outcome: "open", app: publicAppId("friendship"), memberId: member});
  await service.runtimeFor("friendship")!.scoped(tx => tx`update network.members set name='noa@example.com' where app_id='friendship' and id=${member}`);
  const replayed = await post(chat);
  expect(replayed.status).toBe(200);
  const body = await replayed.json() as any;
  expect(body).toEqual({outcome: "handled", replies: [CONTEXT_UNAVAILABLE_REPLY], replyIds: ["sys:msg:blooio:replay-withheld-open:context"], delivery: "collected",
    replyKind: "reply", accountEligible: true, app: publicAppId("friendship"), memberId: member, reason: "context_unavailable"});
  expect(await sql`select status,line from platform.outbound where id=${body.replyIds[0]}`).toEqual([{status: "collected", line: "dry-run"}]);
  expect(await (await post(chat)).json()).toEqual(body);
  const accepted = await receipt({channel: "blooio", messageId: "replay-withheld-open", replyIds: body.replyIds, providerMessageIds: ["provider-replay-withheld"],
    historyRecorded: true, outcome: "accepted"});
  expect(accepted.status).toBe(200);
  expect(escaped).toBe(before);
}, 60_000);

test("an admitted number whose membership no longer binds gets the fixed reply, not a silent handled turn", async () => {
  const phone = "+12125550178", before = escaped;
  const {joined} = await joinFriendshipByText(phone, "unbound");
  const member = joined.memberId as string;
  await service.runtimeFor("friendship")!.scoped(tx => tx`update network.members set name='noa@example.com' where app_id='friendship' and id=${member}`);
  const person = (await service.accounts.personFor(phone))!;
  await sql`update platform.people set lowest_age=null, birth_date=null, birth_lower=null, birth_upper=null, birth_youngest=null, birth_first_exact=null where id=${person.id}`;
  await sql`delete from platform.age_floor where phone_hash=${service.accounts.phoneHash(phone)}`;
  expect(await service.accounts.lowestAge(phone, person)).toBeUndefined();
  const answer = await post(turn("unbound-open", phone, "Tell me something about the weather", "friendship"));
  expect(answer.status).toBe(200);
  const body = await answer.json() as any;
  expect(body).toMatchObject({outcome: "handled", app: publicAppId("friendship"), reason: "context_unavailable", replyKind: "reply", accountEligible: false,
    replies: [CONTEXT_UNAVAILABLE_REPLY], replyIds: ["sys:msg:blooio:unbound-open:context"]});
  expect(escaped).toBe(before);
}, 60_000);

test("UNSHARE takes a SHARE back, so a later grant read copies nothing", async () => {
  const phone = "+12125550183", before = escaped;
  const loveCopy = copyFor(brandOf(APPS.love));
  const {joined} = await joinFriendshipByText(phone, "unshare");
  const friendshipMember = joined.memberId as string;
  clock.advance(MINUTE);
  expect((await post(turn("unshare-love-start", phone, "slop.date", "love"))).status).toBe(200);
  clock.advance(MINUTE);
  // Existing verified member confirms 2nd door via explicit YES without re-entering name/age.
  const loveJoin = await (await post(turn("unshare-love-profile", phone, "YES", "love"))).json() as any;
  expect(loveJoin).toMatchObject({outcome: "handled", app: publicAppId("love"), reason: "joined"});
  const loveMember = loveJoin.memberId as string;
  await service.runtimeFor("friendship")!.scoped(tx => tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, status, valid_from)
    values ('friendship', ${`${friendshipMember}:unshare-climbing`}, ${friendshipMember}, 'interest', 'rock climbing', '{}', 'matchable', 'said', 'confirmed', ${new Date(clock.now() - DAY)})`);
  clock.advance(MINUTE);
  const shared = await (await post(turn("unshare-share", phone, "SHARE", "love"))).json() as any;
  expect(shared).toMatchObject({outcome: "handled", app: publicAppId("love"), memberId: loveMember, replies: [loveCopy.shareDone]});
  const person = (await service.accounts.personFor(phone))!;
  const loveRuntime = service.runtimeFor("love")!;
  const copies = () => loveRuntime.scoped(tx => tx`select value from network.facets where app_id='love' and member_id=${loveMember} and source='share_grant'`);
  expect(await copies()).toEqual([{value: "rock climbing"}]);
  clock.advance(MINUTE);
  const unshared = await (await post(turn("unshare-unshare", phone, "unshare", "love"))).json() as any;
  expect(unshared).toMatchObject({outcome: "handled", app: publicAppId("love"), memberId: loveMember, reason: "handled", replies: [loveCopy.unshareDone]});
  expect(await sql`select from_app, to_app, revoked_at is not null as revoked from platform.share_grants where person_id=${person.id}`)
    .toEqual([{from_app: "friendship", to_app: "love", revoked: true}]);
  expect(await copies()).toEqual([{value: "rock climbing"}]);
  await loveRuntime.scoped(tx => tx`delete from network.facets where app_id='love' and member_id=${loveMember} and source='share_grant'`);
  const read = await applyBaseProfileGrants({people: service.people, banned: async () => false, runtimeFor: app => service.runtimeFor(app), now: clock.now()},
    person.id, {app: "love", memberId: loveMember, runtime: loveRuntime});
  expect(read).toBe(0);
  expect(await copies()).toEqual([]);
  expect(await (await post(turn("unshare-unshare", phone, "unshare", "love"))).json()).toEqual(unshared);
  expect(escaped).toBe(before);
}, 60_000);

test("SHARE copies twenty new interests even when earlier source interests are already held", async () => {
  const phone = "+17185550194", before = escaped;
  const {joined} = await joinFriendshipByText(phone, "sharelimit");
  const friendshipMember = joined.memberId as string;
  const friendshipRuntime = service.runtimeFor("friendship")!;
  clock.advance(MINUTE);
  expect((await post(turn("sharelimit-love-start", phone, "slop.date", "love"))).status).toBe(200);
  clock.advance(MINUTE);
  // Existing verified member confirms 2nd door via explicit YES without re-entering name/age.
  const loveJoin = await (await post(turn("sharelimit-love-profile", phone, "YES", "love"))).json() as any;
  expect(loveJoin).toMatchObject({outcome: "handled", app: publicAppId("love"), reason: "joined"});
  const loveMember = loveJoin.memberId as string;
  for (let i = 0; i < 5; i++)
    await friendshipRuntime.scoped(tx => tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, status, valid_from)
      values ('friendship', ${`${friendshipMember}:held-${i}`}, ${friendshipMember}, 'interest', ${`held interest ${i}`}, '{}', 'matchable', 'said', 'confirmed', ${new Date(clock.now() - (30 - i) * DAY)})`);
  await friendshipRuntime.scoped(tx => tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, status, valid_from)
    values ('friendship', ${`${friendshipMember}:rejected`}, ${friendshipMember}, 'interest', 'rejected interest', '{}', 'matchable', 'said', 'confirmed', ${new Date(clock.now() - 40 * DAY)})`);
  for (let i = 0; i < 20; i++)
    await friendshipRuntime.scoped(tx => tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, status, valid_from)
      values ('friendship', ${`${friendshipMember}:new-${i}`}, ${friendshipMember}, 'interest', ${`new interest ${i}`}, '{}', 'matchable', 'said', 'confirmed', ${new Date(clock.now() - DAY)})`);
  const loveRuntime = service.runtimeFor("love")!;
  for (let i = 0; i < 5; i++)
    await loveRuntime.scoped(tx => tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, status, valid_from)
      values ('love', ${`${loveMember}:held-${i}`}, ${loveMember}, 'interest', ${`held interest ${i}`}, '{}', 'matchable', 'said', 'confirmed', ${new Date(clock.now() - DAY)})`);
  const rejectedId = `${loveMember}:share:${createHash("sha256").update(`${loveMember}\nrejected interest`).digest("hex").slice(0, 16)}`;
  await loveRuntime.scoped(tx => tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, valid_from)
    values ('love', ${rejectedId}, ${loveMember}, 'interest', 'rejected interest', '{}', 'matchable', 'said', 'share_grant', 'rejected', ${new Date(clock.now() - DAY)})`);
  clock.advance(MINUTE);
  const shared = await (await post(turn("sharelimit-share", phone, "SHARE", "love"))).json() as any;
  expect(shared).toMatchObject({outcome: "handled", app: publicAppId("love"), memberId: loveMember});
  const copies = await loveRuntime.scoped(tx => tx<{ value: string }[]>`select value from network.facets where app_id='love' and member_id=${loveMember} and source='share_grant' and status='confirmed' order by value`);
  expect(copies).toHaveLength(20);
  expect(copies.map(c => c.value)).not.toContain("rejected interest");
  expect(escaped).toBe(before);
}, 60_000);

test("a no-keyword join answers with the welcome and the looking-for question in the same handled turn", async () => {
  const phone = "+12125550184", before = escaped;
  expect((await post(turn("network-join-start", phone, "hey there"))).status).toBe(200);
  const joined = await (await post(turn("network-join-profile", phone, "Mo, 30"))).json() as any;
  expect(joined).toMatchObject({outcome: "handled", app: "ntwrk", reason: "joined", replyKind: "reply"});
  // Welcome and looking-for prompt are combined into one ask: reply so /internal/turn-receipt binds provider_message_ids.
  expect(joined.replies).toHaveLength(1);
  expect(joined.replies[0]).toContain(lookingForAsk(30));
  expect(joined.replyIds).toEqual(["ask:in:blooio:network-join-profile"]);
  expect(escaped).toBe(before);
}, 60_000);

test("ordinary Network texts stay out of Local Exchange until the member turns it on", async () => {
  const phone = "+12125550187", before = escaped;
  const say = async (id: string, text: string) => {
    clock.advance(MINUTE);
    const response = await post(turn(id, phone, text));
    expect(response.status).toBe(200);
    return response.json() as Promise<any>;
  };
  expect(await say("exchange-optin-start", "hello")).toMatchObject({ app: "ntwrk", reason: "onboarding_asked" });
  const joined = await say("exchange-optin-join", "Noa, 31");
  expect(joined).toMatchObject({ app: "ntwrk", reason: "joined" });
  expect(await say("exchange-optin-apps", "friendship")).toMatchObject({ app: "ntwrk", outcome: "handled" });
  const listings = () => sql`select title, status from network.exchange_items where member_id=${joined.memberId} order by created_at`;
  const asks = [["exchange-optin-ask", "Looking for a tennis partner this weekend"], ["exchange-optin-free", "free Saturday afternoon"]];
  for (const [id, text] of asks) expect((await say(id!, text!)).reason).not.toBe("exchange");
  expect(await say("exchange-optin-list", "what am I looking for")).toMatchObject({ reason: "standing_intents" });
  expect(await say("exchange-optin-pause", "PAUSE 1")).toMatchObject({ reason: "standing_intents", replies: [expect.stringMatching(/^Paused: /)] });
  expect(await listings()).toEqual([]);
  const person = (await service.accounts.personFor(phone))!;
  const membership = (await service.people.getMembership(person.id, "ntwrk"))!;
  await service.people.putMembership({ ...membership, profile: { ...membership.profile, lanesPreferences: { exchangeEnabled: true, publicTags: [] } } });
  expect(await say("exchange-optin-post", "free bookshelf, pickup in Astoria")).toMatchObject({ reason: "exchange" });
  expect(await listings()).toEqual([{ title: "free bookshelf, pickup in Astoria", status: "active" }]);
  expect(escaped).toBe(before);
}, 60_000);

// spec/textEnrollment.md, "A current Network member's answer controls other-app enrollment"
test("a bare Friends answer to the pending shared-line question enrolls the current member", async () => {
  const phone = "+12125550139";
  const say = async (id: string, text: string) => {
    clock.advance(MINUTE);
    const response = await post(turn(id, phone, text));
    expect(response.status).toBe(200);
    return response.json();
  };
  expect(await say("enrollment-route-start", "hello")).toMatchObject({ app: "ntwrk", reason: "onboarding_asked" });
  expect(await say("enrollment-route-profile", "Ari, 29")).toMatchObject({ app: "ntwrk", reason: "joined" });
  const pending = () => service.people.getPending(service.accounts.phoneHash(phone), "looking_for");
  expect(await pending()).toMatchObject({ app: "ntwrk" });
  expect(await sql`select status,
      (body like '%friends, dating, work%' and body not like '%friends.help%' and body not like '%slop.date%' and body not like '%peon.biz%' and body not like '%Each app you pick%') as disclosed
    from network.messages where id='ask:in:blooio:enrollment-route-profile'`).toEqual([{ status: "collected", disclosed: true }]);
  expect(await say("enrollment-route-explicit", "join friends")).toMatchObject({ app: publicAppId("friendship"), reason: "join_asked" });
  expect(await pending()).toMatchObject({ app: "ntwrk" });
  const person = (await service.accounts.personFor(phone))!;
  expect(await service.people.getMembership(person.id, "friendship")).toBeUndefined();
  const answer = await say("enrollment-route-friendship", "friends");
  expect(await service.people.getMembership(person.id, "friendship")).toMatchObject({ state: "active", firstName: "Ari" });
  expect(answer).toMatchObject({ outcome: "handled", app: "ntwrk", replies: expect.arrayContaining([expect.stringMatching(/set for friends right here/i)]) });
  expect(answer.replies.join(" ")).not.toMatch(/friends\.help|slop\.date|peon\.biz/i);
  expect(await pending()).toBeUndefined();
  expect(await sql`select app_id from platform.consent_events where e164=${phone} and source='looking_for'`)
    .toEqual([{ app_id: "friendship" }]);
}, 60_000);

// spec/textEnrollment.md, "A pending join routes only a possible join answer"
test("a signed shared-line reply to a live Friendship probe stays in Friendship when The Network wrote last", async () => {
  const phone = "+12125550172";
  expect(await (await post(turn("shared-friendship-priority-start", phone, "hello"))).json())
    .toMatchObject({ app: "ntwrk", reason: "onboarding_asked" });
  expect(await (await post(turn("shared-friendship-priority-join", phone, "Mara, 30"))).json())
    .toMatchObject({ app: "ntwrk", reason: "joined" });
  const person = await service.accounts.personFor(phone);
  if (!person) throw new Error("Could not join The Network fixture");
  const ntwrk = await service.people.getMembership(person.id, "ntwrk");
  const friendship = await service.accounts.join(APPS.friendship, { e164: phone, personId: person.id }, {
    firstName: "Mara", age: 30, homeCity: "nyc", consent: { sms: true, wording: APPS.friendship.consent.text },
  });
  if (!ntwrk || !friendship.ok) throw new Error("Could not join both shared-line fixture apps");

  const itemId = "shared-friendship-priority-item";
  const now = clock.now();
  const offered = new Date(now - 2 * MINUTE);
  const last = new Date(now - MINUTE);
  await sql`insert into network.opportunities (app_id,id,kind,state,city,objective,created_at,updated_at)
    values ('friendship',${itemId},'intro','PROPOSED','nyc','Meet for coffee',${offered},${offered})`;
  await sql`insert into network.messages (app_id,id,member_id,direction,channel,body,status,opportunity_id,type,ts)
    values ('friendship','shared-friendship-priority-offer',${friendship.membership.memberId},'outbound','imessage','Would you like to meet?','dry_run',${itemId},'probe',${offered}),
      ('ntwrk','shared-friendship-priority-last',${ntwrk.memberId},'outbound','imessage','How was your weekend?','dry_run',null,'info',${last})`;

  const ntwrkMessages = () => sql`
    select id, direction, status from network.messages
    where app_id = 'ntwrk' and member_id = ${ntwrk.memberId} order by id
  `;
  const before = await ntwrkMessages();
  const id = "shared-friendship-priority-reply";
  const response = await post(turn(id, phone, "Yes, please"));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ app: publicAppId("friendship"), memberId: friendship.membership.memberId });
  expect(await sql`select app_id, member_id from network.messages where id = ${`in:blooio:${id}`}`).toEqual([
    { app_id: "friendship", member_id: friendship.membership.memberId },
  ]);
  expect(await ntwrkMessages()).toEqual(before);
  expect(await service.people.getMembership(person.id, "ntwrk")).toEqual(ntwrk);
}, 60_000);

// spec/lineRouting.md and spec/participationControls.md. Follow a signed conversation through the public commands.
test("a visitor can ask for a plan after signup prompts and a member can get help and decline introductions", async () => {
  const phone = "+12125551441", before = escaped;
  let i = 0;
  const say = async (text: string) => {
    clock.advance(MINUTE);
    const response = await post(turn(`solo-onboarding-${++i}`, phone, text));
    expect(response.status).toBe(200);
    return (await response.json() as { replies: string[] }).replies.join(" ");
  };
  for (const text of ["JOIN NETWORK", "hello", "hi"]) await say(text);
  expect(await say("PLAN FOR ME")).toMatch(/local public events|solo hour/i);
  expect(await service.accounts.personFor(phone)).toBeFalsy();
  expect(await say("Ari, 30")).toMatch(/friends, dating, work/i);
  expect(await say("How can I contact support?")).toContain("text help");
  expect(await say("Can I get a copy of my data?")).toContain("text help");
  expect(await say("Anything fun this week?")).toMatch(/home city/i);
  expect(await say("I want a quiet walk by myself. Please don’t introduce me to anyone.")).toMatch(/paused.+walk/i);
  expect(await say("Is matching on?")).toMatch(/you paused/i);
  expect(await sql`select app_id from platform.consent_events where e164=${phone} and source='looking_for'`).toHaveLength(0);
  expect(escaped).toBe(before);
}, 60_000);

test("finishing the Network interview on the shared line offers a next step", async () => {
  const phone = "+12125551442";
  let i = 0;
  const say = async (text: string) => {
    clock.advance(MINUTE);
    const response = await post(turn(`solo-ending-${++i}`, phone, text));
    expect(response.status).toBe(200);
    return (await response.json() as { replies: string[] }).replies.join(" ");
  };
  for (const text of ["JOIN NETWORK", "Mia, 29, New York", "FRIENDS", "I live in Brooklyn and like climbing."]) await say(text);
  expect(await say("Tuesday evenings")).toMatch(/small groups/i);
  expect(await say("One on one")).toMatch(/plenty to go on/i);
}, 60_000);

// spec/textEnrollment.md, "A pending join routes only a possible join answer"
test("an expired probe cannot route a signed shared-line reply away from the app that wrote last", async () => {
  const phone = "+12125550138";
  const created = await Promise.all([APPS.love, APPS.friendship].map(app => service.accounts.join(
    app, { e164: phone, personId: null }, {
      firstName: "Ren", age: 32, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
    },
  )));
  const [love, friendship] = created;
  if (!love.ok || !friendship.ok) throw new Error("Could not join both fixture apps");
  const expired = "shared-route-expired-probe", at = new Date(clock.now() - 3 * DAY), recent = new Date(clock.now() + MINUTE);
  await sql`insert into network.opportunities (app_id,id,kind,state,city,objective,created_at,updated_at)
    values ('love',${expired},'intro','SKIPPED','nyc','A meeting',${at},${at})`;
  await sql`insert into network.messages (app_id,id,member_id,direction,channel,body,status,opportunity_id,type,ts)
    values ('love','shared-route-expired-message',${love.membership.memberId},'outbound','imessage','Would you like to meet?','dry_run',${expired},'probe',${at}),
      ('friendship','shared-route-recent-message',${friendship.membership.memberId},'outbound','imessage','How was your weekend?','dry_run',null,'info',${recent})`;
  clock.advance(2 * MINUTE);
  const response = await post(turn("enrollment-route-expired-probe", phone, "Thanks, my weekend was nice"));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ app: publicAppId("friendship"), memberId: friendship.membership.memberId });
  expect(await sql`select app_id from network.messages where id='in:blooio:enrollment-route-expired-probe'`).toEqual([{ app_id: "friendship" }]);

  const current = "shared-route-current-probe", probeAt = new Date(clock.now() - 2 * MINUTE);
  await sql`insert into network.opportunities (app_id,id,kind,state,city,objective,created_at,updated_at)
    values ('love',${current},'intro','PROPOSED','nyc','A meeting',${probeAt},${probeAt})`;
  await sql`insert into network.messages (app_id,id,member_id,direction,channel,body,status,opportunity_id,type,ts)
    values ('love','shared-route-current-message',${love.membership.memberId},'outbound','imessage','Would you like to meet?','dry_run',${current},'probe',${probeAt})`;
  clock.advance(MINUTE);
  const active = await post(turn("enrollment-route-current-probe", phone, "Yes, please"));
  expect(active.status).toBe(200);
  expect(await active.json()).toMatchObject({ app: publicAppId("love"), memberId: love.membership.memberId });
}, 60_000);

// spec/notificationAcknowledgement.md, "Count a delivery action only when the store closes a pending delivery"
test("a signed member open turn records activity once, and STOP revokes replay without rerunning the turn",async()=>{
  const phone="+12125550141", before=escaped;
  const first=await post(turn("friendship-join-start",phone,"friends.help","friendship"));expect(first.status).toBe(200);
  expect((await first.json() as any).reason).toBe("onboarding_asked");
  const joined=await post(turn("friendship-join-profile",phone,"Noa, 29","friendship"));expect(joined.status).toBe(200);
  const j=await joined.json() as any;expect(j.reason).toBe("joined");expect(j.replies.length).toBeGreaterThan(0);
  let n=0;
  for (const text of ["I enjoy hiking and cooking", "Saturday afternoons work for me", "Small groups are good"]) {
    clock.advance(MINUTE);expect((await post(turn(`friendship-onboard-${++n}`,phone,text,"friendship"))).status).toBe(200);
  }
  const personId=(await service.accounts.personFor(phone))!.id;
  const delivery=async (id:string)=>{
    await service.notify!.recordSent(
      {personId,app:"friendship",eventType:"requested",subjectId:id,urgency:"requested",summary:"Your update is ready."},
      {deliveryId:id,channel:"imessage",countsTowardCap:true,sentAt:clock.now()},
    );
  };
  const outcome=async (id:string)=>(await sql`select outcome from notify.deliveries where person_id=${personId} and delivery_id=${id}`)[0]?.outcome;
  const firstDelivery="net:open-turn-before", nextDelivery="net:open-turn-after", stopDelivery="net:open-turn-stop";
  await delivery(firstDelivery);
  const wrongApp=await post(turn("friendship-open-other-app",phone,"Tell me something about the weather","love"));
  expect(wrongApp.status).toBe(200);
  expect(await wrongApp.json()).toMatchObject({outcome:"handled",app:publicAppId("love"),memberId:null});
  const readProfile=await post(turn("friendship-open-profile-read",phone,"show my Friends profile","friendship"));
  expect(readProfile.status).toBe(200);
  expect(await readProfile.json()).toMatchObject({outcome:"handled",app:publicAppId("friendship")});
  expect(await service.submitProfile(personId,"friendship",phone,"I enjoy hiking and cooking")).toBe("accepted");
  expect(await outcome(firstDelivery)).toBeNull();

  const input=turn("friendship-open",phone,"Tell me something about the weather","friendship");
  const r=await post(input);expect(r.status).toBe(200);const body=await r.json() as any;
  expect(body.outcome).toBe("open");expect(body.app).toBe(publicAppId("friendship"));expect(body.context.singlePlayer).toBe(false);expect(body.context.activeItems).toBeNull();
  expect(await outcome(firstDelivery)).toBe("acted");
  expect((await sql`select surface,acted from notify.surface_signals where person_id=${personId} and acted>0`))
    .toEqual([{surface:"imessage",acted:1}]);
  await delivery(nextDelivery);
  expect(await (await post(input)).json()).toEqual(body);
  expect(await outcome(nextDelivery)).toBeNull();
  // Canonical receiving is a valid recipient role; the wire's open state must not disable its chat.
  await service.runtimes.get("friendship:nyc")!.scoped(tx=>tx`update network.members set participation_state='receiving' where app_id='friendship' and id=${body.memberId}`);
  const receiving=await post(turn("friendship-receiving-open",phone,"Tell me something about the weather","friendship"));expect(receiving.status).toBe(200);
  const receivingBody=await receiving.json() as any;expect(receivingBody.outcome).toBe("open");expect(receivingBody.context.state).toBe("open");
  expect(await outcome(nextDelivery)).toBe("acted");
  await delivery(stopDelivery);
  expect(await outcome(stopDelivery)).toBeNull();
  expect((await post(turn("friendship-stop",phone,"STOP","friendship"))).status).toBe(200);
  expect(await outcome(stopDelivery)).not.toBe("acted");
  expect((await post(input)).status).toBe(409);
  expect(escaped).toBe(before);
},60_000);

// spec/safetyCase.md, "Direct polite safety requests use the existing counterpart chooser"
test("explicit polite safety requests use the signed member's current counterpart choices", async () => {
  const reporterPhone = "+12125550396";
  const join = (phone: string, firstName: string) => service.accounts.join(
    APPS.friendship, { e164: phone, personId: null }, {
      firstName, age: 31, homeCity: "nyc", consent: { sms: true, wording: APPS.friendship.consent.text },
    },
  );
  const [reporter, past, current] = await Promise.all([
    join(reporterPhone, "Mina"), join("+12125550397", "Nico"), join("+12125550398", "Zoe"),
  ]);
  if (!reporter.ok || !past.ok || !current.ok) throw new Error("Could not join the safety fixtures");
  const rt = service.runtimeFor("friendship")!, reporterId = reporter.membership.memberId;
  // These are already delivered bookings. The journey exercises the signed text reader and durable safety actions.
  const booked = (otherId: string, stage: "done" | "scheduled") => rt.unitOfWork(n => {
    const state = n.exportState(), ids = [reporterId, otherId], now = clock.now();
    const meetingAt = now + (stage === "done" ? -DAY : DAY);
    const opp: NetworkState["opps"][number] = {
      id: `polite-safety-${stage}`, origin: "engine", kind: "intro", category: "social", objective: "Coffee", detail: "Coffee",
      participants: ids, alternates: [], primed: [], status: ids.map(id => [id, "yes"]), explanations: {},
      stage, meetingAt, deadline: now + DAY, createdAt: now - 2 * DAY,
      bookedTold: ids, bookedAt: Object.fromEntries(ids.map(id => [id, now - 2 * DAY])),
      score: 0.8, generator: "fixture",
      components: { fit: 0, mutualBenefit: 0, warmPath: 0, novelty: 0, timingFit: 0, activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0 },
      exploration: false, review: { queuedAt: now - 3 * DAY, deadline: now - 2 * DAY, decision: "approve", reviewer: "fixture" },
      sameDay: false, contacted: ids, reminded: [], feedbackFrom: [], tags: [], replacements: 0,
    };
    state.opps.push(opp);
    n.importState(state);
  });
  const say = async (id: string, text: string) => {
    clock.advance(MINUTE);
    const response = await post(turn(`polite-safety-${id}`, reporterPhone, text, "friendship"));
    expect(response.status).toBe(200);
    return response.json();
  };
  const reports = () => rt.readState(n => n.safetyReports().filter(r => r.reporterId === reporterId));
  const blocks = () => sql`select to_id from network.edges where app_id='friendship' and type='blocked' and from_id=${reporterId} order by to_id`;
  await booked(past.membership.memberId, "done");
  const hypothetical = await say("conditional", "Could you report Nico if I ask later?");
  expect((hypothetical.replies ?? []).join(" ")).not.toMatch(/Who do you mean/i);
  expect(await reports()).toEqual([]);
  expect(await blocks()).toEqual([]);
  expect(await say("request-report", "Could you report my date, he was rude?")).toMatchObject({
    outcome: "handled", replies: [expect.stringMatching(/^Who do you mean: Nico\?/)],
  });
  expect(await reports()).toEqual([]);
  await say("confirm-target", "Nico");
  expect(await reports()).toEqual([expect.objectContaining({ subjectId: past.membership.memberId, kind: "harassment" })]);

  await booked(current.membership.memberId, "scheduled");
  await say("calendar", "Can you block my calendar?");
  await say("delayed", "Can you block Zoe tomorrow?");
  expect(await blocks()).toEqual([{ to_id: past.membership.memberId }]);
  expect(await say("request-block", "Can you block my match?")).toMatchObject({
    outcome: "handled", replies: [expect.stringMatching(/^Done\./)],
  });
  expect((await blocks()).map(row => row.to_id).sort()).toEqual([past.membership.memberId, current.membership.memberId].sort());
  expect(await reports()).toHaveLength(1);
}, 60_000);

test("a committed collection followed by a fault stays unresolved and is never automatically rerun",async()=>{
  const original=service.inbound.bind(service);let handled=0;
  service.inbound=async(...args)=>{handled++;await original(...args);throw new Error("synthetic after-effect fault");};
  const input=turn("fault-after-effects","+12125550131","hello there");
  try {
    expect((await post(input)).status).toBe(409);expect((await post(input)).status).toBe(409);expect(handled).toBe(1);
    // A compliance turn (STOP, START, HELP, leave) whose reply committed before the fault is never sealed:
    // it answers with what committed (inbox.ts rescueCompliance), once, and is never rerun.
    const help=turn("fault-after-help","+12125550132","HELP");
    const rescued=await post(help);expect(rescued.status).toBe(200);
    const rescuedBody=await rescued.json() as any;expect(rescuedBody).toMatchObject({outcome:"handled",reason:"compliance_partial"});expect(rescuedBody.replies.length).toBe(1);
    expect(await (await post(help)).json()).toEqual(rescuedBody);expect(handled).toBe(2);
  } finally { service.inbound=original; }
  await service.tick();expect(handled).toBe(2);
  const [row]=await sql`select status,replies,response,sender,event from platform.inbound where id='msg:blooio:fault-after-effects'`;
  expect(row.status).toBe("unresolved");expect(row.replies).toEqual([]);expect(row.response).toBeNull();expect(row.sender).toBeNull();expect(row.event).toBeNull();
  // The unresolved turn holds this sender's ordinary messages back (at most 10 minutes); STOP, START and
  // HELP are never held back (inbox.ts), so the person can always get help or stop.
  clock.advance(MINUTE);expect((await post(turn("after-fault",input.from,"hello again"))).status).toBe(409);
  expect((await post(turn("after-fault-help",input.from,"HELP"))).status).toBe(200);
},60_000);


test("accepted handled replies repair the single Notify projection after faults, replay and restart, then erase on leave",async()=>{
  const phone="+12125550181",before=escaped;
  expect((await post(turn("handled-join-start",phone,"friends.help","friendship"))).status).toBe(200);
  expect((await post(turn("handled-join-profile",phone,"Mira, 29","friendship"))).status).toBe(200);
  const originalInbound=service.inbound.bind(service);
  service.inbound=async(...args)=>{
    const out=await originalInbound(...args),event=args[0];
    if (event.kind==="message" && event.messageId.startsWith("handled-notify")) {
      const current=service.inboundTurn()!,rt=service.runtimes.get("friendship:nyc")!;
      // Controlled deterministic producer fixture; actual signed collection and Notify owners run unchanged.
      await rt.unitOfWork(()=>{rt.system(current.memberId!,`scheduling:${event.messageId}`,"Your requested schedule is ready.","reply","scheduling");rt.unit.sends.at(-1)!.system=false;});
    }
    return out;
  };
  const actual=service.delivered.bind(service);let fail=true;
  service.delivered=async(...args)=>{await actual(...args);if(fail){fail=false;throw new Error("synthetic after handled Notify SQL commit");}};
  const input=turn("handled-notify",phone,"HELP","friendship");
  const response=await post(input);expect(response.status).toBe(200);const body=await response.json() as any;
  expect(body.replies.length).toBe(2);expect(body.delivery).toBe("collected");expect(escaped).toBe(before);
  const ack:TurnReceiptRequest={channel:input.channel,messageId:input.messageId,replyIds:body.replyIds,outcome:"unknown",providerMessageIds:[],historyRecorded:false};
  expect((await receipt(ack)).status).toBe(200);
  expect((await sql`select delivery_id from notify.deliveries where delivery_id='net:scheduling:handled-notify'`).length).toBe(0);
  const accepted={...ack,outcome:"accepted" as const,providerMessageIds:["handled-proof-1","handled-proof-2"],historyRecorded:true};
  // The signed receipt, collected message status and notification projection must stay consistent if the write fails.
  await sql`alter table platform.inbound add constraint reject_fixture_receipt
    check (id <> 'msg:blooio:handled-notify' or receipt->>'outcome' is distinct from 'accepted')`;
  try {
    expect((await receipt(accepted)).status).toBe(500);
    const [original] = await sql`select receipt from platform.inbound where id = 'msg:blooio:handled-notify'`;
    expect(original.receipt).toEqual(ack);
    const [collected] = await sql`select status from network.messages where id = 'scheduling:handled-notify'`;
    expect(collected.status).toBe("send_unknown");
    expect((await sql`select delivery_id from notify.deliveries where delivery_id = 'net:scheduling:handled-notify'`).length).toBe(0);
  } finally {
    await sql`alter table platform.inbound drop constraint reject_fixture_receipt`;
  }
  expect((await receipt(accepted)).status).toBe(200);
  const [message]=await sql`select ts,notification_recorded_at from network.messages where id='scheduling:handled-notify'`;
  expect(message.notification_recorded_at).toBeNull();
  const [notification]=await sql`select sent_at from notify.deliveries where delivery_id='net:scheduling:handled-notify'`;
  // The signed ACK has no provider timestamp; preserve original message chronology, without claiming provider acceptance time.
  expect(new Date(notification.sent_at).getTime()).toBe(new Date(message.ts).getTime());
  expect(await (await post(input)).json()).toEqual(body);
  expect((await sql`select delivery_id from notify.deliveries where delivery_id='net:scheduling:handled-notify'`).length).toBe(1);
  expect((await sql`select notification_recorded_at from network.messages where id='scheduling:handled-notify'`)[0].notification_recorded_at).not.toBeNull();
  expect(await (await receipt(accepted)).json()).toEqual({ok:true,replayed:true});
  fail=true;
  const restartInput=turn("handled-notify-restart",phone,"HELP","friendship"),restartResponse=await post(restartInput);
  expect(restartResponse.status).toBe(200);const restartBody=await restartResponse.json() as any;
  const restartAck:TurnReceiptRequest={channel:restartInput.channel,messageId:restartInput.messageId,replyIds:restartBody.replyIds,outcome:"accepted",providerMessageIds:["handled-restart-1","handled-restart-2"],historyRecorded:true};
  expect((await receipt(restartAck)).status).toBe(200);
  expect((await sql`select notification_recorded_at from network.messages where id='scheduling:handled-notify-restart'`)[0].notification_recorded_at).toBeNull();
  service.inbound=originalInbound;
  await server.stop(true);await service.close();await start();
  expect((await sql`select delivery_id from notify.deliveries where delivery_id='net:scheduling:handled-notify-restart'`).length).toBe(1);
  expect((await sql`select notification_recorded_at from network.messages where id='scheduling:handled-notify-restart'`)[0].notification_recorded_at).not.toBeNull();
  const person=await service.accounts.personFor(phone);expect(person).toBeDefined();
  await service.accounts.leave(APPS.friendship,{e164:phone,personId:person!.id});
  expect((await post(input)).status).toBe(409);expect((await receipt(accepted)).status).toBe(409);
  expect((await sql`select id from network.messages where id in ('scheduling:handled-notify','scheduling:handled-notify-restart')`).length).toBe(0);
  expect((await sql`select delivery_id from notify.deliveries where delivery_id in ('net:scheduling:handled-notify','net:scheduling:handled-notify-restart')`).length).toBe(0);
  await service.runtimes.get("friendship:nyc")!.start();expect(escaped).toBe(before);
},60_000);

test("completed signed payload expiry retains a tombstone and leaves unresolved effects held",async()=>{
  const input=turn("payload-expiry","+12125550151","HELP");expect((await post(input)).status).toBe(200);
  clock.advance(8*DAY);await service.purge();
  expect((await post(input)).status).toBe(409);
  const [expired]=await sql`select status,request_hash,response,replies,receipt,sender_hash from platform.inbound where id='msg:blooio:payload-expiry'`;
  expect(expired.status).toBe("unresolved");expect(expired.request_hash).toBeDefined();expect(expired.response).toBeNull();expect(expired.replies).toEqual([]);expect(expired.receipt).toBeNull();expect(expired.sender_hash).toBeNull();
  const [interrupted]=await sql`select status,replies from platform.inbound where id='msg:blooio:fault-after-effects'`;
  expect(interrupted.status).toBe("unresolved");expect(interrupted.replies).toEqual([]);
},60_000);

test("full canonical deletion scrubs signed context, replies and receipts without crossing people",async()=>{
  const phone="+12125550161", otherPhone="+12125550162", before=escaped;
  for (const [from, name] of [[phone,"Deleteari"],[otherPhone,"Keepnoa"]]) {
    expect((await post(turn(`delete-join-${name}`,from,"friends.help","friendship"))).status).toBe(200);
    expect((await post(turn(`delete-profile-${name}`,from,`${name}, 29`,"friendship"))).status).toBe(200);
    for (const [i,text] of ["I enjoy hiking and cooking","Saturday afternoons work for me","Small groups are good"].entries()) {
      clock.advance(MINUTE);
      expect((await post(turn(`delete-onboard-${name}-${i}`,from,text,"friendship"))).status).toBe(200);
    }
  }
  const open=turn("delete-open",phone,"Tell me something about the weather","friendship");
  const opened=await post(open);expect(opened.status).toBe(200);
  const openBody=await opened.json() as any;expect(openBody.outcome).toBe("open");
  expect(JSON.stringify(openBody)).toContain("Deleteari");
  const help=turn("delete-help",phone,"HELP","friendship");
  const handled=await post(help);expect(handled.status).toBe(200);
  const helpBody=await handled.json() as any;expect(helpBody.outcome).toBe("handled");expect(helpBody.replyIds.length).toBeGreaterThan(0);
  const ack:TurnReceiptRequest={channel:help.channel,messageId:help.messageId,replyIds:helpBody.replyIds,outcome:"accepted",providerMessageIds:["owned-delete-receipt"],historyRecorded:true};
  expect((await receipt(ack)).status).toBe(200);
  const control=turn("delete-other-person",otherPhone,"Tell me something about the weather","friendship");
  const kept=await post(control);expect(kept.status).toBe(200);const keptBody=await kept.json();
  expect((await sql`select receipt from platform.inbound where id='msg:blooio:delete-help'`)[0].receipt).not.toBeNull();
  const call=async(path:string,body:unknown,cookie?:string)=>fetchWithHost(new URL(path,server.url),{method:"POST",headers:{host:"localhost:5104","content-type":"application/json",...(cookie?{cookie}:{})},body:JSON.stringify(body)});
  expect((await call("/api/auth/otp/start",{phone})).status).toBe(200);
  const login=await call("/api/auth/otp/verify",{phone,code});expect(login.status).toBe(200);
  const cookie=login.headers.get("set-cookie")!.split(";")[0]!;
  expect((await call("/api/me/delete",{scope:"all"},cookie)).status).toBe(200);
  for (const input of [open,help]) {
    const replay=await post(input);expect(replay.status).toBe(409);
    expect(await replay.text()).not.toContain("Deleteari");
    const [row]=await sql`select response,replies,receipt,receipt_hash,sender_hash,member_id,app_id,sender,event from platform.inbound where id=${`msg:${input.channel}:${input.messageId}`}`;
    expect(row).toEqual({response:null,replies:[],receipt:null,receipt_hash:null,sender_hash:null,member_id:null,app_id:null,sender:null,event:null});
  }
  expect((await receipt(ack)).status).toBe(409);
  expect((await sql`select person_id from platform.phone_identities where e164=${phone}`).length).toBe(0);
  expect((await sql`select person_id from platform.phone_identities where e164=${otherPhone}`).length).toBe(1);
  expect(await (await post(control)).json()).toEqual(keptBody);
  expect(escaped).toBe(before);
  await server.stop(true);await service.close();await start();
  expect((await post(open)).status).toBe(409);expect((await receipt(ack)).status).toBe(409);
  expect(await (await post(control)).json()).toEqual(keptBody);expect(escaped).toBe(before);
},60_000);

test("the Cloud turn secret is never also a staff bearer token", () => {
  const make = (o: {tokens?: string; consoleToken?: string}) => new NetworkService({url, clock, photoStorage:null, instance:"turn-secret-separation",
    env:{PLATFORM_ENV:"dev", SERVICE_TURN_SECRET:secret}, networks:[{id:"ntwrk:nyc",matchingEnabled:false}], log:()=>{}, ...o});
  expect(() => make({tokens:`admin@*:${secret}`})).toThrow(/SERVICE_TURN_SECRET must differ/);
  expect(() => make({tokens:`reviewer@love:other-staff-token-0001,admin@*:console-token-00000001`, consoleToken:secret})).toThrow(/SERVICE_TURN_SECRET must differ/);
  expect(() => make({tokens:"admin@*:console-token-00000001", consoleToken:"console-token-00000001"})).not.toThrow();
});


test("isolated route authority fences cross-realm writes and only drains exact durable turns", async () => {
  await server.stop(true); await service.close();
  const authority = {version:1 as const,routeId:"owned-route",generation:"generation-1",audience:"network-owned-qa",realmId:"owned-qa"};
  const begin = clock.now(), policy = {authority,admitUntil:begin+10*MINUTE,drainUntil:begin+20*MINUTE};
  await start(policy);
  const input = {...turn("isolated-help", "+12125550991", "HELP"), networkAuthority:authority};
  const [before] = await sql`select count(*)::int as count from platform.inbound`;
  for (const networkAuthority of [undefined,{...authority,realmId:"production"},{...authority,generation:"old"},{...authority,audience:"wrong"},{...authority,routeId:"other"},{...authority,extra:true}]) {
    expect((await post({...input,networkAuthority})).status).toBe(403);
  }
  const [untouched] = await sql`select count(*)::int as count from platform.inbound`;
  expect(untouched.count).toBe(before.count);
  const accepted = await post(input); expect(accepted.status).toBe(200); const response = await accepted.json() as any;
  const [stored] = await sql`select network_authority,request_hash from platform.inbound where id='msg:blooio:isolated-help'`;
  expect(stored.network_authority).toEqual(authority);
  expect(stored.request_hash).toBe(createHash("sha256").update(JSON.stringify(input)).digest("hex"));
  // Use a distinct fixture name: the separate sharedContext duplicate-first-name
  // defect is tracked explicitly and must not obscure route-authority assertions.
  const phone = "+12125550993";
  let step = 0;
  const qa = (text:string) => ({...turn(`isolated-open-${++step}`,phone,text,"friendship"),networkAuthority:authority});
  for (const [index,text] of ["friends.help","Inez, 29","I enjoy hiking and cooking","Saturday afternoons work for me","Small groups are good"].entries()) {
    // Match the proven normal onboarding sequence: later answers arrive after the prior ask.
    if (index >= 2) clock.advance(MINUTE);
    const response=await post(qa(text)), body=await response.json() as any;
    expect({step:index+1,status:response.status,body}).toMatchObject({status:200,body:{outcome:"handled",reason:expect.any(String)}});
  }
  const open = qa("Tell me about the weather"), opened = await (await post(open)).json() as any;
  expect({stage:"after timed onboarding",body:opened}).toMatchObject({body:{outcome:"open"}});
  const action = {channel:open.channel,messageId:open.messageId,app:opened.app,memberId:opened.memberId,networkAuthority:authority};
  const updates = async (body:Record<string,unknown>) => {
    const raw = JSON.stringify(body);
    return fetch(new URL("/internal/updates",server.url),{method:"POST",headers:{"content-type":"application/json",...await svcSign(secret,{method:"POST",path:"/internal/updates",id:`${open.messageId}:updates`,body:raw,nowS:Math.floor(clock.now()/1000)})},body:raw});
  };
  expect((await updates(action)).status).toBe(200);
  expect((await updates({...action,memberId:"different-member"})).status).toBe(403);
  expect((await updates({...action,networkAuthority:{...authority,generation:"old"}})).status).toBe(403);
  clock.advance(policy.admitUntil-clock.now());
  expect((await updates(action)).status).toBe(200);
  expect(await (await post(input)).json()).toEqual(response);
  expect((await post({...input,text:"STOP"})).status).toBe(409);
  expect((await post({...input,messageId:"isolated-new-after-close"})).status).toBe(403);
  const ack = {channel:input.channel,messageId:input.messageId,replyIds:response.replyIds,outcome:"accepted" as const,providerMessageIds:["synthetic-isolated-receipt"],historyRecorded:false,networkAuthority:authority};
  const escapedBeforeReceipt = escaped;
  expect((await receipt(ack)).status).toBe(200);
  const [savedReceipt] = await sql`select receipt_hash,receipt from platform.inbound where id='msg:blooio:isolated-help'`;
  // Cloud appends the bound authority; Gateway places it after channel. Both
  // sign their own raw bytes, while the previously accepted receipt stays put.
  const gatewayAck = {channel:ack.channel,networkAuthority:{realmId:authority.realmId,audience:authority.audience,generation:authority.generation,routeId:authority.routeId,version:authority.version},messageId:ack.messageId,replyIds:ack.replyIds,outcome:ack.outcome,providerMessageIds:ack.providerMessageIds,historyRecorded:ack.historyRecorded};
  expect(JSON.stringify(gatewayAck)).not.toBe(JSON.stringify(ack));
  expect(await (await receipt(gatewayAck)).json()).toEqual({ok:true,replayed:true});
  expect((await sql`select receipt_hash,receipt from platform.inbound where id='msg:blooio:isolated-help'`)[0]).toEqual(savedReceipt);
  expect(savedReceipt.receipt_hash).toBe(createHash("sha256").update(JSON.stringify(ack)).digest("hex"));
  for (const changed of [
    {...gatewayAck,providerMessageIds:["different-provider-receipt"]},
    {...gatewayAck,historyRecorded:true},
    {...gatewayAck,replyIds:[...gatewayAck.replyIds].reverse().concat("different-reply")},
  ]) expect((await receipt(changed)).status).toBe(409);
  expect((await receipt({...gatewayAck,extra:true} as TurnReceiptRequest)).status).toBe(400);
  const signedBody = JSON.stringify(ack), reorderedBody = JSON.stringify(gatewayAck);
  const wrongSignature = await svcSign(secret,{method:"POST",path:TURN_RECEIPT_PATH,id:`${input.messageId}:receipt`,body:signedBody,nowS:Math.floor(clock.now()/1000)});
  expect((await fetch(new URL(TURN_RECEIPT_PATH,server.url),{method:"POST",headers:{"content-type":"application/json",...wrongSignature},body:reorderedBody})).status).toBe(401);
  expect(escaped).toBe(escapedBeforeReceipt);
  expect((await receipt({...ack,networkAuthority:{...authority,realmId:"wrong"}})).status).toBe(403);
  const raw = JSON.stringify({channel:input.channel,messageId:input.messageId,app:publicAppId("friendship"),memberId:"none",itemId:null,text:"tell them hi",networkAuthority:authority});
  const relay = await fetch(new URL("/internal/relay",server.url),{method:"POST",headers:{"content-type":"application/json",...await svcSign(secret,{method:"POST",path:"/internal/relay",id:`${input.messageId}:relay`,body:raw,nowS:Math.floor(clock.now()/1000)})},body:raw});
  expect(relay.status).toBe(403);
  const openRelay = async (body: Record<string, unknown>, id = open.messageId) => {
    const encoded = JSON.stringify(body);
    return fetch(new URL("/internal/relay",server.url),{method:"POST",headers:{"content-type":"application/json",...await svcSign(secret,{method:"POST",path:"/internal/relay",id,body:encoded,nowS:Math.floor(clock.now()/1000)})},body:encoded});
  };
  const validRelay = {...action,itemId:null,text:open.text};
  const {networkAuthority:_dropRelayAuth,...relayWithoutAuth} = validRelay;
  expect((await openRelay(relayWithoutAuth)).status).toBe(403);
  expect((await openRelay({...validRelay,networkAuthority:{...authority,generation:"old"}})).status).toBe(403);
  expect((await openRelay(validRelay)).status).toBe(200);
  clock.advance(policy.drainUntil-clock.now());
  expect((await post(input)).status).toBe(403);
  expect((await receipt(ack)).status).toBe(403);
  expect((await updates(action)).status).toBe(403);
  expect((await openRelay(validRelay)).status).toBe(403);
  await server.stop(true); await service.close(); await start();
  expect((await post(input)).status).toBe(403);
  expect((await post(turn("legacy-after-isolation", "+12125550992", "HELP"))).status).toBe(200);
}, 60_000);


test("route policy boot validation rejects malformed or non-staging authority", () => {
  const authority = {version:1 as const,routeId:"owned-route",generation:"generation-1",audience:"network-owned-qa",realmId:"owned-qa"};
  const value = {authority,admitUntil:1000,drainUntil:2000};
  const env = {PLATFORM_ENV:"staging",NETWORK_ROUTE_AUTHORITY_POLICY:JSON.stringify(value)};
  const valid = networkRoutePolicy(env);
  expect(valid?.authority).toEqual(authority);
  expect(networkRoutePolicy({})).toBeUndefined();
  expect(routeEnvelopeAllowed(undefined, authority, 0)).toBe(false);
  expect(routeEnvelopeAllowed(valid, authority, 1999)).toBe(true);
  expect(routeEnvelopeAllowed(valid, authority, 2000)).toBe(false);
  for (const bad of [null, [], {...value,extra:true}, {...value,admitUntil:0}, {...value,drainUntil:999}, {...value,drainUntil:Infinity}, {...value,authority:{...authority,url:"https://elsewhere.invalid"}}, {...value,authority:{...authority,version:2}}]) {
    expect(() => networkRoutePolicy({...env,NETWORK_ROUTE_AUTHORITY_POLICY:JSON.stringify(bad)})).toThrow();
  }
  expect(() => networkRoutePolicy({...env,PLATFORM_ENV:"production"})).toThrow();
  expect(() => networkRoutePolicy({...env,PLATFORM_ENV:"dev"})).toThrow();
});

// A real row lock holds both signed requests across the server's drain deadline.
test("isolated actions and receipts recheck the drain window after database lock waits", async () => {
  await server.stop(true); await service.close();
  const authority = {version:1 as const,routeId:"locked-route",generation:"g1",audience:"locked-qa",realmId:"locked-qa"};
  const begin = clock.now(), policy={authority,admitUntil:begin+10*MINUTE,drainUntil:begin+20*MINUTE}; await start(policy);
  const help = {...turn("locked-help", "+12125550994", "HELP"),networkAuthority:authority};
  const handled = await (await post(help)).json() as any;
  let step=0;
  const qa = (text:string) => ({...turn(`locked-open-${++step}`,"+12125550995",text,"friendship"),networkAuthority:authority});
  for (const [index,text] of ["friends.help","Luca, 29","I enjoy hiking and cooking","Saturday afternoons work for me","Small groups are good"].entries()) {
    // Match the proven normal onboarding sequence: later answers arrive after the prior ask.
    if (index >= 2) clock.advance(MINUTE);
    const response=await post(qa(text)), body=await response.json() as any;
    expect({step:index+1,status:response.status,body}).toMatchObject({status:200,body:{outcome:"handled",reason:expect.any(String)}});
  }
  const open=qa("Tell me about the weather"), opened=await (await post(open)).json() as any;
  expect({stage:"after timed onboarding",body:opened}).toMatchObject({body:{outcome:"open"}});
  const[memberBefore]=await sql`select participation_state,participation_window from network.members where app_id='friendship'and id=${opened.memberId}`;
  const locker=new SQL({url,max:1}); let release!:()=>void, locked!:()=>void;
  const released=new Promise<void>(resolve=>{release=resolve;}), acquired=new Promise<void>(resolve=>{locked=resolve;});
  const transaction=locker.begin(async tx=>{
    await tx`select id from platform.inbound where id in ('msg:blooio:locked-help',${`msg:blooio:${open.messageId}`}) order by id for update`;
    locked(); await released;
  });
  await acquired;
  try {
    const ack={channel:help.channel,messageId:help.messageId,replyIds:handled.replyIds,outcome:"accepted" as const,providerMessageIds:["synthetic-locked-receipt"],historyRecorded:false,networkAuthority:authority};
    const action={channel:open.channel,messageId:open.messageId,app:opened.app,memberId:opened.memberId,idempotencyKey:"locked-state-action",state:"busy",from:null,until:null,note:null,networkAuthority:authority};
    const raw=JSON.stringify(action);
    const pendingReceipt=receipt(ack);
    const pendingAction=fetch(new URL("/internal/set-state",server.url),{method:"POST",headers:{"content-type":"application/json",...await svcSign(secret,{method:"POST",path:"/internal/set-state",id:action.idempotencyKey,body:raw,nowS:Math.floor(clock.now()/1000)})},body:raw});
    const deadline=Date.now()+5000; let waiters=0;
    while(Date.now()<deadline){
      const[row]=await admin`select count(*)::int as count from pg_stat_activity where datname=${db} and wait_event_type='Lock' and lower(query) like '%platform.inbound%'`;
      waiters=row.count;if(waiters>=2)break;await sleep(10);
    }
    expect(waiters).toBeGreaterThanOrEqual(2);
    clock.advance(policy.drainUntil-clock.now()); release(); await transaction;
    const [receiptResponse, actionResponse] = await Promise.all([pendingReceipt, pendingAction]);
    expect(receiptResponse.status).toBe(403);
    expect(actionResponse.status).toBe(403);
    const rows=await sql`select id,receipt_hash,action_receipts from platform.inbound where id in ('msg:blooio:locked-help',${`msg:blooio:${open.messageId}`})`;
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.receipt_hash).toBeNull();
      expect(Object.keys(row.action_receipts)).toHaveLength(0);
    }
    const[memberAfter]=await sql`select participation_state,participation_window from network.members where app_id='friendship'and id=${opened.memberId}`;
    expect(memberAfter).toEqual(memberBefore);
    // Expired exact replays remain denied; an accepted receipt is not an extension of the window.
    expect((await receipt(ack)).status).toBe(403);
  } finally {release();await transaction;await locker.close();await server.stop(true);await service.close();await start();}
},60_000);


test("members sharing a first name receive their own context without another person's private details", async () => {
  const phones = ["+12125550891", "+12125550892", "+12125550893"];
  const memberIds: string[] = [];
  for (const [index, phone] of phones.entries()) {
    for (const [step, text] of ["friends.help", `${index === 2 ? "Mira" : "Noa"}, 29`, "I enjoy hiking and cooking",
      "Saturday afternoons work for me", "Small groups are good"].entries()) {
      clock.advance(MINUTE);
      expect((await post(turn(`same-name-${index}-${step}`, phone, text, "friendship"))).status).toBe(200);
    }
    const person = await service.accounts.personFor(phone);
    expect(person).toBeDefined();
    const [member] = await sql`select member_id from platform.memberships where person_id=${person!.id}::uuid and app_id='friendship'`;
    memberIds.push(member.member_id);
  }
  // Controlled stored-data fixtures challenge the actual model-visible projection, not a mock filter.
  await sql`update network.members set name='Noa Riverstone' where app_id='friendship' and id=${memberIds[2]}`;
  await sql`insert into network.facets(app_id,id,member_id,kind,value,privacy_scope,provenance,status)
    values('friendship','same-name-private',${memberIds[1]},'fact','PRIVATE_SAME_NAME_CANARY','agent_private','said','confirmed')`;
  for (const [index, memberId] of memberIds.slice(0, 2).entries()) {
    const values = ["Enjoys board games", "Noa Riverstone", memberIds[2]!, "PRIVATE_SAME_NAME_CANARY"];
    for (const [item, value] of values.entries()) await sql`insert into network.facets(app_id,id,member_id,kind,value,privacy_scope,provenance,status)
      values('friendship',${`same-name-${index}-facet-${item}`},${memberId},'fact',${value},'shareable','said','confirmed')`;
  }
  const before = escaped;
  for (const [index, phone] of phones.slice(0, 2).entries()) {
    const response = await post(turn(`same-name-open-${index}`, phone, "Tell me about the weather", "friendship"));
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.outcome).toBe("open");
    expect(body.context.firstName).toBe("Noa");
    expect(body.context.facets).toContain("Enjoys board games");
    const visible = JSON.stringify(body.context);
    for (const forbidden of ["Noa Riverstone", "PRIVATE_SAME_NAME_CANARY", ...memberIds, ...phones]) expect(visible).not.toContain(forbidden);
  }
  expect(escaped).toBe(before);
}, 60_000);

// This regression must fail on the old UPDATES path: markSeen committed before
// the later route check rejected completion, silently consuming the unread item.
test("expired isolated updates roll back unread and surface changes after a notify row wait", async () => {
  await server.stop(true); await service.close();
  const authority={version:1 as const,routeId:"updates-route",generation:"g1",audience:"updates-qa",realmId:"updates-qa"};
  const policy={authority,admitUntil:clock.now()+10*MINUTE,drainUntil:clock.now()+20*MINUTE};await start(policy);
  const phone="+12125550781";let step=0;
  const qa=(text:string)=>({...turn(`updates-drain-${++step}`,phone,text,"friendship"),networkAuthority:authority});
  for(const[index,text]of["friends.help","Talia, 29","I enjoy hiking and cooking","Saturday afternoons work for me","Small groups are good"].entries()){
    if(index>=2)clock.advance(MINUTE);
    const response=await post(qa(text));expect(response.status).toBe(200);
  }
  const open=qa("Tell me about the weather"),opened=await(await post(open)).json()as any;
  expect({stage:"updates regression open parent",body:opened}).toMatchObject({body:{outcome:"open"}});
  const person=await service.accounts.personFor(phone);expect(person).toBeDefined();
  const[item]=await sql`insert into notify.inbox_items(dedupe_key,person_id,app_id,event_type,subject_id,urgency,summary,created_at)
    values('updates-drain-unread',${person!.id},'friendship','test','updates-drain-unread','requested','Your requested update is ready.',${new Date(clock.now())})returning id`;
  const surfaceBefore=await sql`select surface,active,last_used_at,acted,ignored,ignored_streak from notify.surface_signals where person_id=${person!.id} order by surface`;
  const locker=new SQL({url,max:1});let release!:()=>void,locked!:()=>void;
  const gate=new Promise<void>(r=>{release=r;}),acquired=new Promise<void>(r=>{locked=r;});
  const held=locker.begin(async tx=>{await tx`select id from notify.inbox_items where id=${item.id} for update`;locked();await gate;});await acquired;
  let pending:Promise<Response>|undefined;
  try{
    const body=JSON.stringify({channel:open.channel,messageId:open.messageId,app:opened.app,memberId:opened.memberId,networkAuthority:authority});
    pending=fetch(new URL("/internal/updates",server.url),{method:"POST",headers:{"content-type":"application/json",...await svcSign(secret,{method:"POST",path:"/internal/updates",id:`${open.messageId}:updates`,body,nowS:Math.floor(clock.now()/1000)})},body});
    const deadline=Date.now()+5000;let waiters=0;
    while(Date.now()<deadline){const[row]=await admin`select count(*)::int as count from pg_stat_activity where datname=${db} and wait_event_type='Lock'and lower(query)like'%notify.inbox_items%'`;waiters=row.count;if(waiters)break;await sleep(10);}
    expect(waiters).toBeGreaterThan(0);clock.advance(policy.drainUntil-clock.now());release();await held;
    expect((await pending).status).toBe(403);
    const[after]=await sql`select seen_at,seen_on from notify.inbox_items where id=${item.id}`;
    expect(after).toEqual({seen_at:null,seen_on:null});
    expect(await sql`select surface,active,last_used_at,acted,ignored,ignored_streak from notify.surface_signals where person_id=${person!.id} order by surface`).toEqual(surfaceBefore);
  }finally{release();await held;if(pending)await pending.catch(()=>undefined);await locker.close();await server.stop(true);await service.close();await start();}
},60_000);

// Real service + real owned fixture PostgreSQL: provider receipts remain controlled.
test("explicit saved-profile reads select the app without consuming onboarding or changing profiles", async () => {
  await server.stop(true);
  await service.close();
  await start();
  const phone = "+12125550991";
  for (const app of [APPS.friendship, APPS.love]) {
    await service.accounts.invite(app, phone);
    const person = await service.accounts.personFor(phone);
    expect(person).toBeDefined();
    const joined = await service.accounts.join(
      app,
      { e164: phone, personId: person!.id },
      {
        firstName: "Ari",
        age: 29,
        homeCity: "nyc",
        about: app.id === "friendship" ? "FRIENDSHIP_ONLY programming and camping." : "LOVE_ONLY private dating details.",
        interests: ["climbing"],
        consent: { sms: true, wording: app.consent.text },
      },
    );
    expect(joined.ok).toBe(true);
  }
  const person = (await service.accounts.personFor(phone))!;
  const saved = await Promise.all(
    ["friendship", "love"].map((app) => service.accounts.store.getMembership(person.id, app as "friendship" | "love")),
  );
  clock.advance(MINUTE);
  expect((await post(turn("profile-prime-love", phone, "Love"))).status).toBe(200);
  const pending = async () => {
    const rows =
      await sql<{ id: string; state: string | { asks: unknown; members: unknown[] } }[]>`select id,state from network.network_state where id in ('friendship:nyc','love:nyc') order by id`;
    return rows.map(row => {
      const state = typeof row.state === "string" ? JSON.parse(row.state) : row.state;
      return {
        id: row.id,
        asks: state.asks,
        members: state.members.map((m: any) => ({
          id: m.id,
          stage: m.stage,
          onboarding: m.onboarding,
          pendingAsks: m.pendingAsks,
          awaiting: m.awaiting,
          learned: m.learned,
          asked: m.asked,
          answered: m.answered,
        })),
      };
    });
  };
  const texts = [
    "Please show me the Friendship profile I saved; leave it unchanged.",
    "What does my Friends profile say? Please do not change anything.",
    "Show my saved profile. Do not edit it or suggest matches.",
    "Can you show me my Friends profile?",
    "Could you please show my saved profile?",
    "What is my saved profile?",
    "Show me my Friends profile please.",
    "Read my saved Friends profile, thanks.",
    "Could you read my Friends profile? Thanks.",
    "What's my saved profile?",
    "What's my Friends profile?",
    "Whats my saved profile?",
    "Whats my Friends profile?",
  ];
  for (const [index, text] of texts.entries()) {
    if (index === 2) {
      clock.advance(MINUTE);
      expect((await post(turn("profile-select-friendship", phone, "Friendship"))).status).toBe(200);
    }
    const before = await pending();
    const spies = [...service.runtimes.values()].map((rt) => vi.spyOn(rt.net, "onInbound"));
    const input = turn(`profile-read-${index}`, phone, text);
    try {
      const response = await post(input);
      expect(response.status).toBe(200);
      const body = (await response.json()) as any;
      expect(body.outcome).toBe("handled");
      expect(body.app).toBe(publicAppId("friendship"));
      expect(body.replyKind).toBe("reply");
      expect(body.replies.join("\n")).toContain("FRIENDSHIP_ONLY programming and camping.");
      expect(body.replies.join("\n")).not.toContain("LOVE_ONLY");
      expect(body.replies.join("\n")).toContain("Here's your friends profile:");
      expect(body.replies.join("\n")).toContain("Reply anytime to update it.");
      expect(spies.every((spy) => spy.mock.calls.length === 0)).toBe(true);
      expect(await pending()).toEqual(before);
      expect(
        await Promise.all(
          ["friendship", "love"].map((app) => service.accounts.store.getMembership(person.id, app as "friendship" | "love")),
        ),
      ).toEqual(saved);
      expect(await (await post(input)).json()).toEqual(body);
      expect(
        (
          await receipt({
            channel: input.channel,
            messageId: input.messageId,
            replyIds: body.replyIds,
            outcome: "accepted",
            providerMessageIds: [`fixture-profile-receipt-${index}`],
            historyRecorded: true,
          })
        ).status,
      ).toBe(200);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  }
  const before = await pending();
  const foreign = (await (
    await post(turn("profile-foreign", phone, "Show Maya's Friends profile", "friendship"))
  ).json()) as any;
  expect(foreign.replies.join("\n")).toContain("own number");
  expect(foreign.replies.join("\n")).not.toContain("FRIENDSHIP_ONLY");
  const ambiguous = (await (
    await post(turn("profile-ambiguous", phone, "Show my Friends and Love profiles", "friendship"))
  ).json()) as any;
  expect(ambiguous.replies.join("\n")).toContain("Which profile");
  expect(ambiguous.replies.join("\n")).not.toContain("FRIENDSHIP_ONLY");
  const line = (await (
    await post(turn("profile-forced-line", phone, "Show my Friends profile", "love"))
  ).json()) as any;
  expect(line.app).toBe(publicAppId("love"));
  expect(line.replies.join("\n")).not.toContain("FRIENDSHIP_ONLY");
  expect(await pending()).toEqual(before);
  const unsigned = turn("profile-no-auth", phone, texts[0]!);
  expect(
    (
      await fetch(new URL(TURN_PATH, server.url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(unsigned),
      })
    ).status,
  ).toBe(401);
  const [countsBefore] =
    await sql`select (select count(*) from platform.people) people,(select count(*) from platform.memberships) memberships,(select count(*) from platform.consent_events) consents,(select count(*) from platform.pending_texts) pending`;
  const absent = (await (await post(turn("profile-nonmember", "+12125550992", texts[0]!))).json()) as any;
  expect(absent.replies).toEqual([]);
  const [countsAfter] =
    await sql`select (select count(*) from platform.people) people,(select count(*) from platform.memberships) memberships,(select count(*) from platform.consent_events) consents,(select count(*) from platform.pending_texts) pending`;
  expect(countsAfter).toEqual(countsBefore);
  // An edit is ordinary inbound, never swallowed as a saved-profile read.
  const editSpies = [...service.runtimes.values()].map((rt) => vi.spyOn(rt.net, "onInbound"));
  try {
    const edited = await post(
      turn("profile-edit-intent", phone, "Change my Friends profile to say I like kayaking", "friendship"),
    );
    expect(edited.status).toBe(200);
    expect(editSpies.some((spy) => spy.mock.calls.length > 0)).toBe(true);
  } finally {
    for (const spy of editSpies) spy.mockRestore();
  }
  const membershipBeforeGuards = await Promise.all(
    ["friendship", "love"].map((app) => service.accounts.store.getMembership(person.id, app as "friendship" | "love")),
  );
  for (const [index, [text, floor]] of ([
    ["What's my profile? I'm 15.", 15],
    ["What's my profile? I'm 15 y.o.", 15],
    ["What's my profile, I'm 12 btw", 13],
    ["What's on my profile? I'm 15.", 13],
  ] as const).entries()) {
    const compound = (await (await post(turn(`profile-compound-age-${index}`, phone, text))).json()) as any;
    expect(compound.replies.join("\n")).not.toContain("Which profile");
    expect(compound.replies.join("\n")).not.toContain("own number");
    expect(compound.replies.join("\n")).not.toContain("FRIENDSHIP_ONLY");
    expect(await service.accounts.lowestAge(phone, person)).toBe(floor);
  }
  await service.accounts.store.setPhoneHold(phone, "recycled_number", clock.now());
  const held = (await (await post(turn("profile-held", phone, texts[0]!))).json()) as any;
  expect(held.replies).toEqual([]);
  await service.accounts.store.setPhoneHold(phone, null, clock.now());
  await service.accounts.store.suppress(service.accounts.phoneHash(phone), "synthetic fixture", clock.now());
  const suppressed = (await (await post(turn("profile-suppressed", phone, texts[0]!))).json()) as any;
  expect(suppressed.replies).toEqual([]);
  await service.accounts.store.unsuppress(service.accounts.phoneHash(phone));
  await service.accounts.recordConsent({
    e164: phone,
    app: "friendship",
    state: "opted_out",
    source: "keyword:stop",
    wording: "STOP",
    at: clock.now(),
  });
  const pendingBeforeStop = await pending();
  const stopped = (await (await post(turn("profile-opted-out", phone, texts[0]!))).json()) as any;
  // Existing stopHint may send its ordinary compliance reminder; it must never disclose saved data.
  expect(stopped.replies.join("\n")).not.toContain("FRIENDSHIP_ONLY");
  expect(stopped.replies.join("\n")).not.toContain("LOVE_ONLY");
  expect(stopped.replies.join("\n")).not.toContain("Here's your ");
  expect(await pending()).toEqual(pendingBeforeStop);
  expect(await service.accounts.optedIn("friendship", phone)).toBe(false);
  expect(
    await Promise.all(
      ["friendship", "love"].map((app) => service.accounts.store.getMembership(person.id, app as "friendship" | "love")),
    ),
  ).toEqual(membershipBeforeGuards);
}, 60_000);

test("retention keeps a stuck signed turn until staff resolve it, then removes its tombstone", async () => {
  const id = "msg:blooio:fault-after-effects";
  const [before] = await sql`select status,sender_hash from platform.inbound where id=${id}`;
  expect(before.status).toBe("unresolved");expect(before.sender_hash).not.toBeNull();
  clock.advance(inboxKeepMs + turnTombstoneKeepMs + DAY);await service.purge();
  const [kept] = await sql`select status,sender_hash from platform.inbound where id=${id}`;
  expect(kept?.status).toBe("unresolved");expect(kept?.sender_hash).not.toBeNull();
  expect(await service.inbox.resolve(id)).toBe(true);
  await service.purge();
  expect(await sql`select id from platform.inbound where id=${id}`).toEqual([]);
}, 60_000);

test("retention keeps the sender key of a signed turn left processing until staff resolve it", async () => {
  const at = new Date(clock.now() - inboxKeepMs - turnTombstoneKeepMs - DAY);
  await sql`insert into platform.inbound (id, received_at, arrived_at, lease_at, status, request_hash, sender_hash)
    values ('msg:blooio:orphan-processing', ${at}, ${at}, ${at}, 'processing', 'fixture-orphan-hash', 'fixture-orphan-sender-key')`;
  await service.purge();
  const [kept] = await sql`select status,sender_hash from platform.inbound where id='msg:blooio:orphan-processing'`;
  expect(kept).toEqual({ status: "unresolved", sender_hash: "fixture-orphan-sender-key" });
  await service.purge();
  expect(await service.inbox.resolve("msg:blooio:orphan-processing")).toBe(true);
  await service.purge();
  expect(await sql`select id from platform.inbound where id='msg:blooio:orphan-processing'`).toEqual([]);
}, 60_000);

test("account erasure clears the sender key of a signed turn that staff never resolved", async () => {
  const phone = "+12125550185";
  await joinFriendshipByText(phone, "erase-stuck");
  const person = (await service.accounts.personFor(phone))!;
  const at = new Date(clock.now() - DAY);
  const expired = new Date(clock.now() - inboxKeepMs - turnTombstoneKeepMs - DAY);
  const key = service.accounts.phoneHash(phone);
  await sql`insert into platform.inbound (id, received_at, arrived_at, status, request_hash, sender_hash)
    values ('msg:blooio:erase-stuck', ${at}, ${at}, 'unresolved', 'fixture-erase-hash', ${key}),
      ('msg:blooio:erase-orphan', ${expired}, ${expired}, 'processing', 'fixture-erase-orphan-hash', ${key})`;
  await service.purge();
  expect(await sql`select status, sender_hash from platform.inbound where id='msg:blooio:erase-orphan'`)
    .toEqual([{ status: "unresolved", sender_hash: key }]);
  expect(await service.accounts.deleteAll({ e164: phone, personId: person.id })).toBe(true);
  expect(await sql`select status, sender_hash, sender, event from platform.inbound where id='msg:blooio:erase-stuck'`)
    .toEqual([{ status: "unresolved", sender_hash: null, sender: null, event: null }]);
  expect(await sql`select status, sender_hash, sender, event from platform.inbound where id='msg:blooio:erase-orphan'`)
    .toEqual([{ status: "unresolved", sender_hash: null, sender: null, event: null }]);
  await service.purge();
  expect(await sql`select id from platform.inbound where id in ('msg:blooio:erase-stuck','msg:blooio:erase-orphan')`)
    .toEqual([{ id: "msg:blooio:erase-stuck" }]);
}, 60_000);

// spec/memberAge.md, "Commit a stated age before projecting it across apps".
test("a signed dotted age statement lowers the durable age across apps", async () => {
  const e164 = "+16465550194";
  for (const app of [APPS.friendship, APPS.love]) {
    await service.accounts.invite(app, e164);
    const person = (await service.accounts.personFor(e164))!;
    const joined = await service.accounts.join(app, { e164, personId: person.id }, {
      firstName: "Ari", age: 29, homeCity: "nyc",
      consent: { sms: true, wording: app.consent.text },
    });
    expect(joined.ok).toBe(true);
  }
  const person = (await service.accounts.personFor(e164))!;
  const ages = async () => {
    const floor = await service.accounts.lowestAge(e164, person);
    const members = await sql`select app_id as app, age from network.members where person_id=${person.id} order by app_id`;
    return { floor, members };
  };
  const readBack = (age: number) => ({ floor: age, members: [{ app:"friendship", age }, { app:"love", age }] });

  const reported = await post(turn("age-dotted-reported", e164, `She said "I'm 15 y.o."`, "friendship"));
  expect(reported.status).toBe(200);
  expect(await ages()).toEqual(readBack(29));
  clock.advance(MINUTE);

  const future = await post(turn("age-dotted-future", e164, "I'm 12 y.o., in two years.", "friendship"));
  expect(future.status).toBe(200);
  expect(await ages()).toEqual(readBack(29));
  clock.advance(MINUTE);

  const own = turn("age-dotted-current", e164, "I'm 15 y.o. I live in NYC.", "friendship");
  const response = await post(own);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ outcome: "handled" });
  expect(await ages()).toEqual(readBack(15));
  expect(await (await post(own)).json()).toMatchObject({ outcome: "handled" });
  expect(await ages()).toEqual(readBack(15));
}, 60_000);

// spec/memberAge.md, "A half age needs age wording to confirm an under-13 refusal".
test("a signed current half-age requires explicit age wording before removing a membership", async () => {
  const phone = "+12125550196";
  const app = APPS.friendship;
  await service.accounts.invite(app, phone);
  const person = (await service.accounts.personFor(phone))!;
  const joined = await service.accounts.join(app, { e164: phone, personId: person.id }, {
    firstName: "Ari", age: 17, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
  });
  expect(joined.ok).toBe(true);

  const current = async () => {
    const floor = await service.accounts.lowestAge(phone, person);
    const [member] = await sql`select state from platform.memberships where person_id=${person.id} and app_id='friendship'`;
    return { floor, state: member?.state };
  };
  for (const [i, text] of ["I'm 3 and I am undefeated", "I'm 12.5 miles away", "I'm 12.5 y.o., in two years",
    "I'm 16 and a quarter years old tomorrow"].entries()) {
    clock.advance(MINUTE);
    expect((await post(turn(`signed-half-age-negative-${i}`, phone, text, "friendship"))).status).toBe(200);
    expect(await current()).toEqual({ floor: 17, state: "active" });
  }

  clock.advance(MINUTE);
  expect((await post(turn("signed-loose-half-age", phone, "I'm 12.5", "friendship"))).status).toBe(200);
  expect(await current()).toEqual({ floor: 13, state: "active" });

  clock.advance(MINUTE);
  expect((await post(turn("signed-explicit-half-age", phone, "I'm 12.5 years old", "friendship"))).status).toBe(200);
  expect(await current()).toEqual({ floor: 12, state: "removed" });
}, 60_000);

// spec/memberAge.md, "Commit a stated age before projecting it across apps".
test("signed fractional ages distinguish an explicit current age from a height or future birthday", async () => {
  const cases = [
    ["+12125550191", "I'm 7.5 years old", 7],
    ["+12125550192", "I'm 5 1/2 years old", 5],
    ["+12125550193", "I'm 12 and 3 months old", 12],
    ["+12125550195", "I'm 12 years and 3 months old", 12],
    ["+16465550191", "I just turned 7 1/2", 13, "active"],
    ["+16465550192", "I just turned 7.5", 13, "active"],
  ] as const;
  const app = APPS.friendship;
  for (const [phone, disclosure, age, expectedState = "removed"] of cases) {
    await service.accounts.invite(app, phone);
    const person = (await service.accounts.personFor(phone))!;
    const joined = await service.accounts.join(app, { e164: phone, personId: person.id }, {
      firstName: "Ari", age: 17, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
    });
    expect(joined.ok).toBe(true);

    const state = async () => {
      const [membership] = await sql`select state from platform.memberships where person_id=${person.id} and app_id='friendship'`;
      return membership?.state;
    };
    const controls = ["I'm 5.5", "I'm 5 1/2, slim", "I'm 12 and 3 months sober",
      "I'm 12 and 3 months old, in two years", "I just turned 7.5 miles away",
      "When I turned 7.5, I moved", `She said "${disclosure}."`];
    for (const [i, text] of controls.entries()) {
      clock.advance(MINUTE);
      expect((await post(turn(`fraction-age-control-${phone}-${i}`, phone, text, "friendship"))).status).toBe(200);
      expect(await service.accounts.lowestAge(phone, person)).toBe(17);
      expect(await state()).toBe("active");
    }

    clock.advance(MINUTE);
    const message = turn(`fraction-age-disclosure-${phone}`, phone, disclosure, "friendship");
    expect((await post(message)).status).toBe(200);
    expect(await service.accounts.lowestAge(phone, person)).toBe(age);
    expect(await state()).toBe(expectedState);
    expect((await post(message)).status).toBe(200);
    expect(await service.accounts.lowestAge(phone, person)).toBe(age);
  }
}, 60_000);

// spec/memberAge.md, "A near birthday gives an estimate for the present age".
test("signed birthday wording keeps a distant age separate from an upcoming weekday", async () => {
  const phone = "+16465550198";
  const app = APPS.friendship;
  await service.accounts.invite(app, phone);
  const person = (await service.accounts.personFor(phone))!;
  const joined = await service.accounts.join(app, { e164: phone, personId: person.id }, {
    firstName: "Ari", age: 29, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
  });
  expect(joined.ok).toBe(true);

  for (const [i, text] of ["I'll be 18 in two years", "I'm turning 18 in two years", "I turn 18 in two years"].entries()) {
    clock.advance(MINUTE);
    expect((await post(turn(`distance-birthday-age-${i}`, phone, text, "friendship"))).status).toBe(200);
    expect(await service.accounts.lowestAge(phone, person)).toBe(29);
  }

  clock.advance(MINUTE);
  const age = turn("upcoming-weekday-birthday", phone, "I'm 18 y.o. this Friday", "friendship");
  expect((await post(age)).status).toBe(200);
  expect(await service.accounts.lowestAge(phone, person)).toBe(17);
}, 60_000);

test("a signed age with months projects the minor's age to other app memberships", async () => {
  const phone = "+12125550197";
  for (const app of [APPS.friendship, APPS.love]) {
    await service.accounts.invite(app, phone);
    const person = (await service.accounts.personFor(phone))!;
    const joined = await service.accounts.join(app, { e164: phone, personId: person.id }, {
      firstName: "Ari", age: 29, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
    });
    expect(joined.ok).toBe(true);
  }
  const person = (await service.accounts.personFor(phone))!;
  const age = turn("fraction-age-across-apps", phone, "I'm 17 years and 3 months old.", "friendship");
  expect((await post(age)).status).toBe(200);
  expect(await service.accounts.lowestAge(phone, person)).toBe(17);
  const stored = await sql`select app_id as app, age from network.members where person_id=${person.id} order by app_id`;
  expect(stored).toEqual([{ app: "friendship", age: 17 }, { app: "love", age: 17 }]);
}, 60_000);

// spec/travelPresence.md, "Story: Tell the Network my travel dates"; spec/product/stories.md F26
test("a corrected return date replaces the saved trip instead of leaving the old end in matching", async () => {
  const phone = "+12125550190", otherPhone = "+12125550189", app = APPS.friendship;
  const joined = await service.accounts.join(app, { e164: phone, personId: null }, {
    firstName: "Noor", age: 34, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
  });
  if (!joined.ok) throw new Error(`Travel correction fixture signup failed: ${joined.error}`);
  const otherJoined = await service.accounts.join(app, { e164: otherPhone, personId: null }, {
    firstName: "Mina", age: 31, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
  });
  if (!otherJoined.ok) throw new Error(`Travel correction other-member signup failed: ${otherJoined.error}`);
  const date = (offset: number) => new Date(clock.now() + offset * DAY).toISOString().slice(0, 10);
  const at = (value: string) => new Date(fromLocal(Number(value.slice(0, 4)), Number(value.slice(5, 7)), Number(value.slice(8, 10)), 0, CITY_TZ.sf));
  const start = date(7), end = date(11), shortenedEnd = date(9), extendedEnd = date(10), shiftedStart = date(8);
  const statement = (from: string, to: string) => `I will be in San Francisco from ${from} until ${to}.`;
  const tripsFor = (memberId: string) => sql`select city, from_at, to_at from network.presence
    where app_id=${app.id} and member_id=${memberId} and type='temporary' order by from_at, to_at`;
  const trips = () => tripsFor(joined.membership.memberId);
  const otherTrips = () => tripsFor(otherJoined.membership.memberId);
  const declare = (id: string, text: string) => post(turn(id, phone, text, app.id));
  const declareOther = (id: string, text: string) => post(turn(id, otherPhone, text, app.id));
  expect((await (await declareOther("travel-correct-other-save", statement(start, end))).json()).replies[0]).toContain("Saved in friends.help");
  expect((await (await declare("travel-correct-save", statement(start, end))).json()).replies[0]).toContain("Saved in friends.help");
  expect(await trips()).toEqual([{ city: "sf", from_at: at(start), to_at: at(end) }]);
  expect(await otherTrips()).toEqual([{ city: "sf", from_at: at(start), to_at: at(end) }]);
  expect((await (await declare("travel-correct-shorten", statement(start, shortenedEnd))).json()).replies[0]).toContain(`until ${shortenedEnd}`);
  expect(await trips()).toEqual([{ city: "sf", from_at: at(start), to_at: at(shortenedEnd) }]);
  expect(await otherTrips()).toEqual([{ city: "sf", from_at: at(start), to_at: at(end) }]);
  expect((await (await declare("travel-correct-extend", statement(start, extendedEnd))).json()).replies[0]).toContain(`until ${extendedEnd}`);
  expect(await trips()).toEqual([{ city: "sf", from_at: at(start), to_at: at(extendedEnd) }]);
  expect((await (await declare("travel-correct-shift-start", statement(shiftedStart, extendedEnd))).json()).replies[0]).toContain(`from ${shiftedStart} until ${extendedEnd}`);
  expect(await trips()).toEqual([{ city: "sf", from_at: at(shiftedStart), to_at: at(extendedEnd) }]);
  expect(await otherTrips()).toEqual([{ city: "sf", from_at: at(start), to_at: at(end) }]);
  expect((await (await declare("travel-correct-overlap", statement(date(9), date(12)))).json()).replies[0]).toContain("Saved in friends.help");
  expect(await trips()).toHaveLength(2);
  expect((await (await declare("travel-correct-separate", statement(date(17), date(19)))).json()).replies[0]).toContain("Saved in friends.help");
  expect(await trips()).toHaveLength(3);
  expect(await otherTrips()).toEqual([{ city: "sf", from_at: at(start), to_at: at(end) }]);
}, 60_000);

test("a member who turns Local Exchange off on the lanes page leaves exchange matching", async () => {
  const before = escaped;
  const api = (path: string, body: unknown, cookie?: string) => fetchWithHost(new URL(path, server.url), {
    method: "POST", headers: { host: "localhost:5101", "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body),
  });
  const member = async (phone: string, name: string) => {
    const say = async (id: string, text: string) => {
      clock.advance(MINUTE);
      const response = await post(turn(`${phone}-${id}`, phone, text));
      expect(response.status).toBe(200);
      return response.json() as Promise<any>;
    };
    expect(await say("start", "hello")).toMatchObject({ app: "ntwrk", reason: "onboarding_asked" });
    const joined = await say("join", name);
    expect(joined).toMatchObject({ app: "ntwrk", reason: "joined" });
    expect(await say("apps", "friendship")).toMatchObject({ app: "ntwrk", outcome: "handled" });
    expect((await api("/api/auth/otp/start", { phone })).status).toBe(200);
    const login = await api("/api/auth/otp/verify", { phone, code });
    expect(login.status).toBe(200);
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const lanes = async (body: Record<string, unknown>) => {
      const saved = await api("/api/me/domains", body, cookie);
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject({ ok: true });
    };
    return { say, lanes, memberId: joined.memberId as string };
  };
  const ines = await member("+12125550281", "Ines, 34"), omar = await member("+12125550282", "Omar, 36");
  const matched = async () => {
    const [all, city] = (await Promise.all([loadSnapshot(sql, clock.now()), loadSnapshot(sql, clock.now(), { app: "ntwrk", city: "nyc" })]))
      .map(snap => snap.exchangeItems?.filter(item => item.memberId === ines.memberId || item.memberId === omar.memberId).map(item => item.title).sort() ?? []);
    expect(all).toEqual(city);
    return city;
  };
  await ines.lanes({ exchangeEnabled: true });
  await omar.lanes({ exchangeEnabled: true });
  expect(await ines.say("post", "free bookshelf, pickup in Astoria")).toMatchObject({ reason: "exchange" });
  expect(await omar.say("post", "ISO a bookshelf in Astoria")).toMatchObject({ reason: "exchange" });
  expect(await matched()).toEqual(["a bookshelf in Astoria", "free bookshelf, pickup in Astoria"]);
  await ines.lanes({ exchangeEnabled: false });
  expect(await matched()).toEqual(["a bookshelf in Astoria"]);
  await ines.lanes({ exchangeEnabled: true });
  await omar.lanes({ tags: [] });
  expect(await matched()).toEqual(["a bookshelf in Astoria", "free bookshelf, pickup in Astoria"]);
  const lena = await member("+12125550283", "Lena, 29");
  const lenaPerson = (await service.accounts.personFor("+12125550283"))!;
  const lenaRow = async (app: "friendship" | "ntwrk", lanesPreferences: Record<string, unknown>) => {
    const row = (await service.people.getMembership(lenaPerson.id, app))!;
    await service.people.putMembership({ ...row, profile: { ...row.profile, lanesPreferences } });
  };
  const lenaListed = async () => (await loadSnapshot(sql, clock.now(), { app: "ntwrk", city: "nyc" })).exchangeItems
    ?.filter(item => item.memberId === lena.memberId).map(item => item.title) ?? [];
  await lenaRow("friendship", { publicTags: [] });
  await lena.lanes({ exchangeEnabled: true });
  expect(await lena.say("post", "free desk lamp, pickup in Astoria")).toMatchObject({ reason: "exchange" });
  expect(await lenaListed()).toEqual(["free desk lamp, pickup in Astoria"]);
  await lena.lanes({ exchangeEnabled: false });
  expect((await service.people.getMembership(lenaPerson.id, "friendship"))!.profile.lanesPreferences).toEqual({ exchangeEnabled: false, publicTags: [] });
  expect(await lenaListed()).toEqual([]);
  await lena.lanes({ exchangeEnabled: true });
  expect(await lenaListed()).toEqual(["free desk lamp, pickup in Astoria"]);
  await lenaRow("ntwrk", { exchangeEnabled: false, publicTags: [] });
  expect(await lenaListed()).toEqual(["free desk lamp, pickup in Astoria"]);
  const lenaFriendship = (await service.people.getMembership(lenaPerson.id, "friendship"))!;
  await service.people.putMembership({ ...lenaFriendship, state: "removed" });
  expect(await lenaListed()).toEqual([]);
  await service.people.putMembership({ ...lenaFriendship, state: "removed", profile: { ...lenaFriendship.profile, lanesPreferences: { exchangeEnabled: false, publicTags: [] } } });
  await lenaRow("ntwrk", { exchangeEnabled: true, publicTags: [] });
  expect(await lenaListed()).toEqual(["free desk lamp, pickup in Astoria"]);
  expect(await matched()).toEqual(["a bookshelf in Astoria", "free bookshelf, pickup in Astoria"]);
  expect(escaped).toBe(before);
}, 60_000);

test("a lanes page save after STOP does not opt the member back in", async () => {
  const phone = "+12125550291", before = escaped;
  const api = (path: string, body: unknown, cookie?: string) => fetchWithHost(new URL(path, server.url), {
    method: "POST", headers: { host: "localhost:5101", "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body),
  });
  const say = async (id: string, text: string) => {
    clock.advance(MINUTE);
    const response = await post(turn(`${phone}-${id}`, phone, text));
    expect(response.status).toBe(200);
    return response.json() as Promise<any>;
  };
  await say("start", "hello");
  expect(await say("join", "Rhea, 33")).toMatchObject({ app: "ntwrk", reason: "joined" });
  await say("apps", "friendship");
  await say("stop", "STOP");
  const person = (await service.accounts.personFor(phone))!;
  const state = async () => ({
    memberships: (await service.people.memberships(person.id)).map(m => `${m.app}:${m.state}`).sort(),
    consent: await Promise.all((["ntwrk", "friendship", "love", "career"] as const).map(async app => resolveConsent(await service.people.lastConsent(phone, app)))),
    members: (await sql`select app_id, opted_out from network.members where person_id=${person.id} order by app_id`).map(r => `${r.app_id}:${r.opted_out}`),
  });
  const stopped = await state();
  expect(stopped).toEqual({ memberships: ["friendship:paused", "ntwrk:paused"], consent: Array(4).fill("opted_out"), members: ["friendship:true", "ntwrk:true"] });
  expect((await api("/api/auth/otp/start", { phone })).status).toBe(200);
  const login = await api("/api/auth/otp/verify", { phone, code });
  expect(login.status).toBe(200);
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  for (const lanes of [{ enable: ["love", "career"] }, { disable: ["friendship"] }]) {
    clock.advance(MINUTE);
    const saved = await api("/api/me/domains", lanes, cookie);
    expect(saved.status).toBe(403);
    expect(await saved.json()).toMatchObject({ ok: false, error: "stopped" });
    expect(await state()).toEqual(stopped);
  }
  expect(escaped).toBe(before);
}, 60_000);

test("a delayed rejoin or turn-on older than a newer leave stays paused and opted out", async () => {
  const phone = "+12125550292", before = escaped;
  const say = async (id: string, text: string, receivedAt?: number) => {
    clock.advance(MINUTE);
    const at = receivedAt ?? clock.now();
    const response = await post({ ...turn(`${phone}-${id}`, phone, text), receivedAt: at });
    return { status: response.status, at, body: await response.json().catch(() => ({})) as any };
  };
  await say("hello", "hello");
  expect((await say("join", "Mara, 34")).body).toMatchObject({ app: "ntwrk", reason: "joined" });
  await say("apps", "dating and friends");
  const person = (await service.accounts.personFor(phone))!;
  const laneState = async (app: "love" | "friendship") => ({
    membership: (await service.people.getMembership(person.id, app))?.state,
    optedIn: await service.accounts.optedIn(app, phone),
    domains: (await service.accounts.memberDomains(person.id, phone)).enabledDomains,
    memberOptedOut: (await sql`select opted_out from network.members where person_id=${person.id} and app_id=${app}`).map(r => r.opted_out),
  });
  expect((await laneState("love")).membership).toBe("active");
  expect((await laneState("friendship")).membership).toBe("active");

  // spec/models/turn_consent.md projectionsMatchLedger: a live membership is paused and its
  // network member opted out exactly when the ledger resolves opted_out. The delayed rejoin
  // below was sent after the first leave but before the newer join and leave, so the newer
  // leave stays authoritative (the ordinary join path already pauses via stopped()).
  const leave1 = await say("leave-dating-1", "leave dating");
  expect(leave1.status).toBe(200);
  expect((await say("join-dating", "join dating")).status).toBe(200);
  expect((await laneState("love")).membership).toBe("active");
  expect((await say("leave-dating-2", "leave dating")).status).toBe(200);
  expect((await laneState("love")).membership).toBe("removed");
  await say("delayed-rejoin-dating", "rejoin dating", leave1.at + 30_000);
  const love = await laneState("love");
  expect(love.optedIn).toBe(false);
  expect(love.membership).toBe("paused");
  expect(love.domains).not.toContain("love");
  expect(love.memberOptedOut).toEqual([true]);

  // The same stale ordering through the domain-command alias.
  const leaveFriends1 = await say("leave-friends-1", "leave friends");
  expect(leaveFriends1.status).toBe(200);
  expect((await say("join-friends", "join friends")).status).toBe(200);
  expect((await laneState("friendship")).membership).toBe("active");
  expect((await say("leave-friends-2", "leave friends")).status).toBe(200);
  await say("delayed-turn-on-friends", "turn on friends", leaveFriends1.at + 30_000);
  const friendship = await laneState("friendship");
  expect(friendship.optedIn).toBe(false);
  expect(friendship.membership).toBe("removed");
  expect(friendship.domains).not.toContain("friendship");
  expect(friendship.memberOptedOut.every(Boolean)).toBe(true);

  // A fresh, timely turn-on still reactivates the paused lane.
  expect((await say("turn-on-dating-fresh", "turn on dating")).status).toBe(200);
  const resumed = await laneState("love");
  expect(resumed.optedIn).toBe(true);
  expect(resumed.membership).toBe("active");
  expect(resumed.domains).toContain("love");

  // The same stale ordering against a domain turn-off (no app/global opt-out in
  // the ledger): a delayed "turn on dating" received before the newer
  // "turn off dating" must not undo the turn-off.
  const turnOff = await say("turn-off-dating", "turn off dating");
  expect(turnOff.status).toBe(200);
  expect((await laneState("love")).domains).not.toContain("love");
  await say("delayed-turn-on-dating", "turn on dating", turnOff.at - 30_000);
  const stillOff = await laneState("love");
  expect(stillOff.domains).not.toContain("love");
  expect(stillOff.membership).toBe("paused");

  // A fresh turn-on after the turn-off still reactivates the lane.
  expect((await say("turn-on-dating-again", "turn on dating")).status).toBe(200);
  const backOn = await laneState("love");
  expect(backOn.membership).toBe("active");
  expect(backOn.domains).toContain("love");
  expect(escaped).toBe(before);
}, 60_000);

test("domain enable tie rules: app opt-out and turn-off lose a tie, global STOP wins it, mixed stale and fresh domains filter per domain", async () => {
  const phone = "+12125550293", before = escaped;
  const say = async (id: string, text: string, receivedAt?: number) => {
    clock.advance(MINUTE);
    const at = receivedAt ?? clock.now();
    const response = await post({ ...turn(`${phone}-${id}`, phone, text), receivedAt: at });
    return { status: response.status, at, body: await response.json().catch(() => ({})) as any };
  };
  await say("hello", "hello");
  expect((await say("join", "Mara, 34")).body).toMatchObject({ app: "ntwrk", reason: "joined" });
  await say("apps", "dating and friends");
  const person = (await service.accounts.personFor(phone))!;
  const laneState = async (app: "love" | "friendship") => ({
    membership: (await service.people.getMembership(person.id, app))?.state,
    optedIn: await service.accounts.optedIn(app, phone),
    domains: (await service.accounts.memberDomains(person.id, phone)).enabledDomains,
  });
  expect((await laneState("love")).membership).toBe("active");
  expect((await laneState("friendship")).membership).toBe("active");

  // Mixed command: dating is stale (enable received before the turn-off),
  // friendship is fresh. Only friendship is forwarded; dating stays off and
  // the reply does not claim dating was turned on.
  const turnOff = await say("turn-off-dating", "turn off dating");
  expect(turnOff.status).toBe(200);
  expect((await laneState("love")).domains).not.toContain("love");
  const mixed = await say("mixed-stale-fresh", "enable dating and friends", turnOff.at - 30_000);
  expect(mixed.status).toBe(200);
  const mixedLove = await laneState("love");
  expect(mixedLove.domains).not.toContain("love");
  expect(mixedLove.membership).toBe("paused");
  expect((await laneState("friendship")).domains).toContain("friendship");
  expect(mixed.body.replies.join(" ")).not.toMatch(/Love (is|are)/);
  expect(mixed.body.replies.join(" ")).toContain("Love stays paused.");

  // Domain turn-off tie: an enable received at exactly the turn-off time
  // wins, matching the app opt-out rule (the enable is recorded later).
  expect((await say("turn-on-dating-tie", "turn on dating", turnOff.at)).status).toBe(200);
  const tieOn = await laneState("love");
  expect(tieOn.domains).toContain("love");
  expect(tieOn.membership).toBe("active");

  // App opt-out tie: an enable received at exactly the leave time wins.
  const leave = await say("leave-dating", "leave dating");
  expect(leave.status).toBe(200);
  expect((await laneState("love")).optedIn).toBe(false);
  expect((await say("turn-on-dating-leave-tie", "turn on dating", leave.at)).status).toBe(200);
  const leaveTie = await laneState("love");
  expect(leaveTie.optedIn).toBe(true);
  expect(leaveTie.domains).toContain("love");
  expect(leaveTie.membership).toBe("active");

  // Mixed command where the stale domain is stale because of a newer leave
  // (not a turn-off): dating stays opted out and paused, friendship is fresh,
  // and the reply names the lane that stayed paused.
  const leave2 = await say("leave-dating-2", "leave dating");
  expect(leave2.status).toBe(200);
  expect((await laneState("love")).optedIn).toBe(false);
  const mixedLeave = await say("mixed-stale-leave-fresh", "enable dating and friends", leave2.at - 30_000);
  expect(mixedLeave.status).toBe(200);
  const mixedLeaveLove = await laneState("love");
  expect(mixedLeaveLove.optedIn).toBe(false);
  expect(mixedLeaveLove.domains).not.toContain("love");
  expect(mixedLeaveLove.membership).not.toBe("active");
  expect((await laneState("friendship")).domains).toContain("friendship");
  expect(mixedLeave.body.replies.join(" ")).toContain("Love stays paused.");
  expect(mixedLeave.body.replies.join(" ")).not.toMatch(/Love (is|are)/);

  // Global STOP tie: an enable received at exactly the STOP time loses
  // (spec/carrierConsent.md: a global STOP beats a simultaneous app opt-in),
  // even after a fresh START resumes the routed app.
  const stop = await say("stop", "STOP");
  expect(stop.status).toBe(200);
  expect((await laneState("love")).optedIn).toBe(false);
  expect((await say("start", "START")).status).toBe(200);
  const stopTie = await say("turn-on-dating-stop-tie", "turn on dating", stop.at);
  expect(stopTie.status).toBe(200);
  const stillStopped = await laneState("love");
  expect(stillStopped.optedIn).toBe(false);
  // The domain row stays enabled through a STOP (a fresh START resumes it);
  // the tie enable must not reactivate the membership or the opt-in.
  expect(stillStopped.membership).not.toBe("active");
  expect(stopTie.body.replies.join(" ")).not.toMatch(/Love (is|are)/);
  expect(escaped).toBe(before);
}, 60_000);
