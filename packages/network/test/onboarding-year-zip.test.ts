import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { MINUTE, SimClock } from "@thenetwork/core";
import { styleViolations } from "../../core/src/smsCopy.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { TURN_PATH, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { dropTestDb, pgAvailable, testDb } from "../../db/test/pg.ts";
import { APPS, enrollmentApps, prefixedAppDomain } from "../../platform/src/apps.ts";
import { DryRunAdapter } from "../service/channel.ts";
import {
  enrolledText,
  googleConnectionCommand,
  LOOKING_FOR_ASK,
  LOOKING_FOR_ASK_MINOR,
  NetworkService,
  parseJoinText,
  WEBHOOK_PATH,
  zipHomeOf,
} from "../service/service.ts";
import { extractMemberDealbreakers, networkQaCommand } from "../service/member-command.ts";
import { participationCommand } from "../service/participation-controls.ts";
import { brandOf, copyFor, ELIZA_NOTICE } from "../src/copy.ts";

const T = 300_000;
const START = Date.UTC(2026, 11, 22, 5, 0, 0); // 2026-12-22
const DAY_KEY = 20261222;
const SECRET = "whsec_year_zip_test";

describe("simplified adult onboarding: birth year, zip code, domain prefix, and Google status", () => {
  test("zipHomeOf resolves launch ZIP centroids and metro prefixes, and rejects non-launch US ZIPs", () => {
    expect(zipHomeOf("10012")).toEqual({ city: "nyc", neighborhood: "SoHo / NoHo", zip: "10012" });
    expect(zipHomeOf("zip 94107")).toEqual({ city: "sf", neighborhood: "Potrero Hill / Dogpatch", zip: "94107" });
    expect(zipHomeOf("94558")).toEqual({ city: "sf", zip: "94558" }); // Napa / North Bay
    expect(zipHomeOf("90210")).toMatchObject({ city: "la", zip: "90210" });
    expect(zipHomeOf("60614")).toMatchObject({ city: "chicago", zip: "60614" });
    expect(zipHomeOf("33131")).toMatchObject({ city: "miami", zip: "33131" });
    expect(zipHomeOf("98101")).toBeUndefined(); // Seattle
    expect(zipHomeOf("78701")).toBeUndefined(); // Austin
  });

  test("parseJoinText parses name + birth year + zip/city while failing closed on boundary/minor/conflict cases", () => {
    expect(parseJoinText("Odi, 1996, 10012", [], true, DAY_KEY)).toEqual({
      age: 29,
      name: "Odi",
      homeCity: "nyc",
      zip: "10012",
      neighborhood: "SoHo / NoHo",
    });

    expect(parseJoinText("Sam born 1994 94107", [], true, DAY_KEY)).toEqual({
      age: 31,
      name: "Sam",
      homeCity: "sf",
      zip: "94107",
      neighborhood: "Potrero Hill / Dogpatch",
    });

    expect(parseJoinText("Maya 1998 NYC", [], true, DAY_KEY)).toEqual({
      age: 27,
      name: "Maya",
      homeCity: "nyc",
    });

    // Real-world regression from prod: "Ryan, 2/15/1980, napa, ca"
    expect(parseJoinText("Ryan, 2/15/1980, napa, ca", [], true, DAY_KEY)).toEqual({
      age: 46,
      birthDate: 19800215,
      name: "Ryan",
      homeCity: "sf",
      neighborhood: "Napa",
    });

    // Exact 18th-birthday boundary year (2008 in 2026): fail closed and require full birthday
    expect(parseJoinText("Alex, 2008, 10012", [], true, DAY_KEY)).toEqual({
      needsExactBirthday: true,
      name: "Alex",
      homeCity: "nyc",
      zip: "10012",
      neighborhood: "SoHo / NoHo",
    });

    // Unambiguously under 18 (2011 in 2026) -> worstAge = 14 so minor gate triggers
    expect(parseJoinText("Kid, 2011, 10012", [], true, DAY_KEY)).toEqual({
      age: 14,
      name: "Kid",
      homeCity: "nyc",
      zip: "10012",
      neighborhood: "SoHo / NoHo",
    });

    // Contradicting typed age + birth year -> ageConflict
    expect(parseJoinText("Sam, 35, 2005", [], true, DAY_KEY)).toEqual({
      ageConflict: true,
      name: "Sam",
    });

    // Non-launch US ZIP -> invalidHome + requestedLocation for friendly city-waitlist capture
    expect(parseJoinText("Sam, 1995, 98101", [], true, DAY_KEY)).toEqual({
      age: 30,
      name: "Sam",
      invalidHome: true,
      requestedLocation: "98101",
    });
    expect(parseJoinText("Konstantin, 1990, Berlin", [], true, DAY_KEY)).toEqual({
      age: 35,
      name: "Konstantin",
      invalidHome: true,
      requestedLocation: "Berlin",
    });
  });

  test.each([
    "Maya, 29, moved to NYC in 2012",
    "Maya, 29. I graduated from NYU in 2019",
    "Maya, 29, started my company in 2020",
    "Maya, 29, ran the 2025 marathon",
    "Maya, 29, my birthday party was in 2020",
    "Maya, 29, MY BIRTHDAY PARTY WAS IN 2020",
    "Maya, 29, my daughter was born in 2012",
    "Maya, 29, my twin boys were born in 2012",
    "Maya, 29, my daughter was born in Brooklyn, NY in 2012",
    "Maya, 29, my daughter was born here in 2012",
    "Maya, 29, my daughter born in 2012",
    "Maya, 29, my daughter, born in 2012",
    "Maya, 29, my little girl born 2012",
    "Maya, 29, my kid's birthday is in 2012",
    "Maya, 29, my kid’s birthday is in 2012",
    "Maya, 29, my son's birth year is 2012",
    "Maya, 29, our twins were born in 2012",
    "Maya, 29, have a son born in 2012",
    "Maya, born in Ohio, graduated from NYU in 2019",
    "Maya, born in Ohio, Moved to NYC in 2012",
    "Maya, born in Brooklyn, NY, moved to LA in 2012",
    "Maya, born in Ohio and moved here in 2012",
    "Maya, born in Ohio, in 2012 I ran a marathon",
  ])("a year that dates an event is not a birth year: %s", text => {
    expect(parseJoinText(text, [], true, DAY_KEY)).toEqual({ name: "Maya" });
  });

  test("a birth year still counts beside an event year", () => {
    expect(parseJoinText("Maya, born 1996, graduated college in 2018", [], true, DAY_KEY)).toEqual({ age: 29, name: "Maya" });
    expect(parseJoinText("Maya, born in Brooklyn, NY in 1996", [], true, DAY_KEY)).toEqual({ age: 29, name: "Maya" });
    expect(parseJoinText("Maya, born 1996, my daughter was born in 2012", [], true, DAY_KEY)).toEqual({ age: 29, name: "Maya" });
    expect(parseJoinText("Maya, 1996, been here since about 2015", [], true, DAY_KEY)).toEqual({ age: 29, name: "Maya" });
  });

  test.each([
    "Kid, 2012, 10012",
    "I was born in 2012 and moved here in 2019",
    "Kid, my birth year is in 2012",
    "Kid, in 2012 I was born",
    "Kid, I was born here in 2012",
    "Kid, birthday in early 2012",
    "Kid, my birthday is in 2012",
    "Kid, my bday's in 2012",
    "Kid, in 2012 is my birthday",
    "Kid, my mom says I was born in 2012",
    "Kid, from 2012",
    "Kid, born in NYC in 2012",
    "Kid, my name is Kid born in 2012",
    "Kid, me and my twin were born in 2012",
    "Kid, my twin brother and I were born in 2012",
    "Kid, my twin and me were born in 2012",
    "Kid, my brother and me were born in 2012",
    "Kid, my sister and myself were born in 2012",
    "Kid, my twin and me were born in Brooklyn, NY in 2012",
    "Kid, my dad says my birthday is in 2012",
    "Kid, I'm a girl born in 2012",
    "Kid, my sister is 9 and I was born in 2012",
    "Kid, born in Brooklyn, NY in 2012",
    "Kid, born in brooklyn, ny in 2012",
    "KID, BORN IN BROOKLYN, NY IN 2012",
    "Kid, born in Queens, New York, in 2012",
    "Kid, born in Brooklyn, in 2012",
    "Kid, born and raised in Brooklyn, NY in 2012",
    "Kid, born in Brooklyn, NY in 2012 and moved here in 2019",
  ])("a minor's birth year still counts: %s", text => {
    expect(parseJoinText(text, [], true, DAY_KEY).age).toBe(13);
  });

  // spec/memberAge.md, "Each age statement is a range of possible birth dates": the birth year reader of the chat does not change a join answer.
  test.each([
    ["Sam, artist, 1994, 10012", { name: "Sam", age: 31, homeCity: "nyc", zip: "10012", neighborhood: "SoHo / NoHo" }],
    ["Sam, 1994, moved here in 2015", { name: "Sam", age: 31 }],
    ["Sam, 29, born 1997", { name: "Sam", age: 28 }],
    ["Sam, 1994 and 1995", { name: "Sam" }],
    ["Ana, 29. I love hiking", { name: "Ana" }],
    ["Leo, I was born in 2011", { name: "Leo", age: 14 }],
  ])("the join answer %j keeps its reading", (answer, reading) => {
    expect(parseJoinText(answer, [], true, DAY_KEY)).toEqual(reading);
  });

  // The year of another event gives no age in a join answer either, so the person is asked for it.
  test.each([
    ["Ana, 29. I was born in Ohio. In 2010 I moved here", { name: "Ana" }],
    ["Ana, opened a bakery in 2010", { name: "Ana" }],
  ])("the event year in %j gives no age", (answer, reading) => {
    expect(parseJoinText(answer, [], true, DAY_KEY)).toEqual(reading);
  });

  test("prefixedAppDomain routes explicit domain prefixes without false positives on ordinary sentences", () => {
    expect(prefixedAppDomain("peon.biz hello")).toEqual({ app: "career", rest: "hello" });
    expect(prefixedAppDomain("slop.date: hey there")).toEqual({ app: "love", rest: "hey there" });
    expect(prefixedAppDomain("www.friends.help - what's up")).toEqual({ app: "friendship", rest: "what's up" });
    expect(prefixedAppDomain("I love pizza")).toBeUndefined();
    expect(prefixedAppDomain("peon.biz")).toBeUndefined();
  });

  test("googleConnectionCommand matches status/connect/disconnect queries without false positives", () => {
    expect(googleConnectionCommand("Is my google connected?")).toBe("status");
    expect(googleConnectionCommand("check my gmail status")).toBe("status");
    expect(googleConnectionCommand("connect google")).toBe("connect");
    expect(googleConnectionCommand("CONNECT")).toBe("connect");
    expect(googleConnectionCommand("disconnect my google")).toBe("disconnect");
    expect(googleConnectionCommand("I met someone who works at Google")).toBeUndefined();
    expect(googleConnectionCommand("Can you google coffee shops near me?")).toBeUndefined();
    expect(participationCommand("Unpause introductions")).toEqual({ kind: "mode", pause: false });
    expect(participationCommand("unpause my matches")).toEqual({ kind: "mode", pause: false });
  });

  test("adult 18+ joinAsk, LOOKING_FOR_ASK, and enrolledText pass SMS style rules with zero sister-app URLs or dead ends", () => {
    for (const app of Object.values(APPS)) {
      const c = copyFor(brandOf(app));
      expect(c.joinAsk(18)).toContain("year born");
      expect(c.joinAsk(18)).toContain("zip code");
      expect(styleViolations(c.joinAsk(18), { firstContact: true })).toEqual([]);
      expect(styleViolations(c.invited(18), { firstContact: true })).toEqual([]);
    }
    expect(LOOKING_FOR_ASK).not.toMatch(/friends\.help|slop\.date|peon\.biz|Each app you pick|Message frequency varies/i);
    expect(LOOKING_FOR_ASK_MINOR).not.toMatch(/\b(love|work|dating|both)\b|friends\.help|slop\.date|peon\.biz|Each app you pick|Message frequency varies/i);
    expect(styleViolations(LOOKING_FOR_ASK)).toEqual([]);
    expect(styleViolations(LOOKING_FOR_ASK_MINOR)).toEqual([]);

    for (const subset of [[APPS.career], [APPS.friendship, APPS.career], [APPS.friendship, APPS.love, APPS.career]]) {
      const enrolled = enrolledText(subset, true);
      expect(enrolled).toContain("both sides say yes first");
      expect(enrolled).not.toContain("double opt-in");
      expect(enrolled).toContain("https://ntwrk.party/connect");
      expect(enrolled).not.toMatch(/friends\.help|slop\.date|peon\.biz|Gmail|solo idea|another service/i);
      expect(styleViolations(enrolled, { contactAllow: ["https://ntwrk.party/connect"] })).toEqual([]);
    }
  });

  test("natural-language lane selection and live Network Q&A parsers handle casual phrasing safely without false positives", () => {
    // Casual positive lane selections
    expect(enrollmentApps("friends and work")).toEqual(["friendship", "career"]);
    expect(enrollmentApps("just friends")).toEqual(["friendship"]);
    expect(enrollmentApps("mostly friends")).toEqual(["friendship"]);
    expect(enrollmentApps("looking for dates")).toEqual(["love"]);
    expect(enrollmentApps("open to friends and career")).toEqual(["friendship", "career"]);
    expect(enrollmentApps("both friends and work")).toEqual(["friendship", "career"]);
    expect(enrollmentApps("all of it")).toEqual(["friendship", "love", "career"]);
    expect(enrollmentApps("mix")).toEqual(["friendship", "love", "career"]);
    expect(enrollmentApps("a mix")).toEqual(["friendship", "love", "career"]);
    expect(enrollmentApps("everything")).toEqual(["friendship", "love", "career"]);
    expect(enrollmentApps("FRIENDSHIP")).toEqual(["friendship"]);
    expect(enrollmentApps("LOVE")).toEqual(["love"]);
    expect(enrollmentApps("CAREER")).toEqual(["career"]);
    expect(enrollmentApps("ALL THREE")).toEqual(["friendship", "love", "career"]);
    // Strict consent safety preserved on questions, hedges, negations, and prose
    expect(enrollmentApps("I'm not interested at all")).toEqual([]);
    expect(enrollmentApps("Friends?")).toEqual([]);
    expect(enrollmentApps("A job")).toEqual([]);
    expect(enrollmentApps("Maybe dating later.")).toEqual([]);
    expect(enrollmentApps("No work, friends, dating")).toEqual([]);
    expect(enrollmentApps("My friend asked me to type dating")).toEqual([]);
    expect(enrollmentApps("both")).toEqual([]);

    // Live Network Q&A positive matches
    expect(networkQaCommand("how many people are in the network?")).toEqual({ kind: "stats" });
    expect(networkQaCommand("how many users?")).toEqual({ kind: "stats" });
    expect(networkQaCommand("anyone near me?")).toEqual({ kind: "stats" });
    expect(networkQaCommand("who's in SF?")).toEqual({ kind: "stats", city: "sf" });
    expect(networkQaCommand("how many people are in NYC?")).toEqual({ kind: "stats", city: "nyc" });
    expect(networkQaCommand("how does this work?")).toEqual({ kind: "how_it_works" });
    expect(networkQaCommand("what can you do?")).toEqual({ kind: "how_it_works" });
    expect(networkQaCommand("what do I do next?")).toEqual({ kind: "how_it_works" });
    expect(networkQaCommand("how do I invite a friend?")).toEqual({ kind: "invite_vouch" });
    expect(networkQaCommand("can I add my friend?")).toEqual({ kind: "invite_vouch" });
    expect(networkQaCommand("how do I vouch a friend?")).toEqual({ kind: "invite_vouch" });

    // Never intercept normal matching requests, roster privacy questions, or named invites
    expect(networkQaCommand("find me a climbing buddy")).toBeUndefined();
    expect(networkQaCommand("set up a dinner")).toBeUndefined();
    expect(networkQaCommand("anyone up for coffee?")).toBeUndefined();
    expect(networkQaCommand("actually I'm down to meet some local friends for coffee or golf")).toBeUndefined();
    expect(networkQaCommand("Who else has joined the network?")).toBeUndefined();
    expect(networkQaCommand("What is the network?")).toBeUndefined();
    expect(networkQaCommand("what can you do for me?")).toBeUndefined();
    expect(networkQaCommand("Invite my friend Maya")).toBeUndefined();
    expect(networkQaCommand("VOUCH +12125550199")).toBeUndefined();

    // A contrast clause about the member is not a dealbreaker item.
    expect(extractMemberDealbreakers("Dealbreakers: smokers, but I love dogs")).toEqual(["smokers"]);
    expect(extractMemberDealbreakers("don't match me with smokers but I do love coffee")).toEqual(["smokers"]);
    expect(extractMemberDealbreakers("what I don't want is smokers, however I love dogs")).toEqual(["smokers"]);
    expect(extractMemberDealbreakers("Dealbreakers: no smokers, loud clubs, small talk"))
      .toEqual(["no smokers", "loud clubs", "small talk"]);
    // Saying there are no dealbreakers saves nothing, however it is explained.
    expect(extractMemberDealbreakers("Dealbreakers: none, smokers are fine")).toEqual([]);
    expect(extractMemberDealbreakers("Dealbreakers: nothing \u2014 drinkers welcome")).toEqual([]);
    expect(extractMemberDealbreakers("Dealbreakers: no smokers, loud clubs")).toEqual(["no smokers", "loud clubs"]);
  });
});

let url: string;
let sql: SQL;
let phoneSeq = 0;
const newPhone = () => `+1917555${String(7100 + ++phoneSeq).padStart(4, "0")}`;
let evt = 0;
const open: NetworkService[] = [];

function createService(clock: SimClock, devMatching: string[] = []) {
  const directs: { app: string; to: string; body: string }[] = [];
  const s = new NetworkService({
    url,
    clock,
    instance: "year-zip",
    log: () => {},
    env: { PLATFORM_ENV: "dev", NETWORK_ALLOW_MINORS: "0" },
    networks: [
      { id: "ntwrk:nyc", matchingEnabled: false },
      { id: "ntwrk:sf", matchingEnabled: false },
      { id: "friendship:nyc", matchingEnabled: true },
      { id: "love:nyc", matchingEnabled: true },
      { id: "career:nyc", matchingEnabled: true },
      { id: "career:sf", matchingEnabled: true },
    ],
    devMatching,
    tokens: "admin:adm-tok",
    webhookSecret: SECRET,
    network: { seed: 1 },
    adapter: (_net, rt) => {
      const a = new DryRunAdapter(() => {});
      a.direct = async (to, body) => {
        directs.push({ app: rt.app.id, to, body });
        return "dry_run";
      };
      return a;
    },
  });
  open.push(s);
  return { s, directs };
}

async function sendText(s: NetworkService, clock: SimClock, from: string, body: string): Promise<string> {
  const n = ++evt;
  const raw = JSON.stringify({
    id: `evt_${n}`,
    type: "message.received",
    api_version: "2026-10-01",
    created_at: clock.now(),
    organization_id: "org_test",
    data: { message_id: `msg_${n}`, sender: from, chat_id: from, text: body, protocol: "imessage" },
  });
  const res = await s.fetch(new Request(`http://127.0.0.1${WEBHOOK_PATH}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-blooio-signature": signBlooioPayload(SECRET, raw, Math.floor(clock.now() / 1000)),
    },
    body: raw,
  }));
  expect(res.status).toBe(200);
  clock.advance(MINUTE);
  return (await res.json()).result as string;
}

const memberRow = async (app: string, e164: string) =>
  (await sql`select m.id, m.home_city, m.home_area, m.age from network.members m
    join platform.phone_identities ph on ph.person_id = m.person_id
    where m.app_id = ${app} and ph.e164 = ${e164}`)[0] as { id: string; home_city: string; home_area: string | null; age: number | null } | undefined;

const outboundBodies = async (memberId: string) =>
  (await sql`select body from network.messages where member_id = ${memberId} and direction = 'outbound' order by ts, id`).map(r => (r as { body: string }).body);

describe.skipIf(!pgAvailable)("simplified onboarding + unified flow + Google status (Postgres)", () => {
  beforeAll(async () => {
    url = await testDb();
    sql = new SQL({ url, max: 2 });
  }, T);

  afterEach(async () => {
    for (const s of open.splice(0)) await s.close().catch(() => {});
  });

  afterAll(async () => {
    for (const s of open) await s.close().catch(() => {});
    await sql?.close();
    await dropTestDb();
  });

  test("year+zip signup saves zip/neighborhood, skips paused copy when lanes are live, asks what they want right after lane pick without duplicate welcome, and answers Google status live", async () => {
    const clock = new SimClock(START);
    const { s, directs } = createService(clock, ["career:nyc", "friendship:nyc", "love:nyc"]);
    await s.start();

    const odi = newPhone();
    expect(await sendText(s, clock, odi, "hey")).toBe("join_asked");
    expect(directs.at(-1)!.body).toContain("year born, and zip code");

    expect(await sendText(s, clock, odi, "Odi, 1996, 10012")).toBe("joined");
    const ntwrkMember = (await memberRow("ntwrk", odi))!;
    expect(ntwrkMember.home_city).toBe("nyc");
    expect(ntwrkMember.home_area).toBe("SoHo / NoHo");
    expect(ntwrkMember.age).toBe(29);

    const joinReplies = await outboundBodies(ntwrkMember.id);
    expect(joinReplies.at(-1)).toContain("Hi Odi, you’re in The Network.");
    expect(joinReplies.at(-1)).not.toContain("New introductions are paused");

    // Pick CAREER -> immediately asks what they want, no duplicate welcome wall on next message!
    expect(await sendText(s, clock, odi, "CAREER")).toBe("handled");
    const careerMember = (await memberRow("career", odi))!;
    expect(careerMember.home_city).toBe("nyc");
    expect(careerMember.home_area).toBe("SoHo / NoHo");

    const afterEnroll = (await outboundBodies(ntwrkMember.id)).at(-1)!;
    expect(afterEnroll).toContain("You're set for work right here.");
    expect(afterEnroll).toContain("both sides say yes first");
    expect(afterEnroll).not.toContain("double opt-in");
    expect(afterEnroll).toContain("https://ntwrk.party/connect");
    expect(afterEnroll).not.toMatch(/friends\.help|slop\.date|peon\.biz|solo idea|another service/i);

    // Next message enters q1 directly (no second "Hi Odi, I'm the Network's agent (an AI)" wall)
    // and skips the neighborhood question because 10012 already supplied SoHo / NoHo!
    expect(await sendText(s, clock, odi, "Looking to meet AI founders and engineers")).toBe("handled");
    const afterWant = (await outboundBodies(ntwrkMember.id)).at(-1)!;
    expect(afterWant).not.toContain("I'm the Network's agent");
    expect(afterWant).toBe("Thanks, that helps. When are you usually free?");

    // Live Google connection status check (not connected -> connected)
    expect(await sendText(s, clock, odi, "Is my google connected?")).toBe("handled");
    expect((await outboundBodies(ntwrkMember.id)).at(-1)!).toContain("isn't connected yet");
    expect((await outboundBodies(ntwrkMember.id)).at(-1)!).toContain("/connect");

    // Mark Google connected directly in platform.connected_sources and re-ask
    const personId = (await sql`select person_id::text as id from platform.phone_identities where e164 = ${odi}`)[0]!.id as string;
    await sql`insert into platform.connected_sources (id, person_id, provider, scopes, sync_mode, status, created_at, updated_at, last_synced_at)
      values (gen_random_uuid(), ${personId}::uuid, 'google', ARRAY['google.calendar.read','google.gmail.triage'], 'continuous_proposals', 'connected', now(), now(), ${new Date(clock.now())})`;

    expect(await sendText(s, clock, odi, "Is my google connected?")).toBe("handled");
    const connectedReply = (await outboundBodies(ntwrkMember.id)).at(-1)!;
    expect(connectedReply).toContain("Yes — your Google account (Gmail & Calendar) is connected");
    expect(connectedReply).toContain("/connect");
  }, T);

  test("an adult who says when they moved here is asked for an age again, not declined as a minor for good", async () => {
    const clock = new SimClock(START);
    const { s, directs } = createService(clock, ["career:nyc", "friendship:nyc", "love:nyc"]);
    await s.start();

    const maya = newPhone();
    expect(await sendText(s, clock, maya, "hey")).toBe("join_asked");
    expect(await sendText(s, clock, maya, "Maya, 29, moved to NYC in 2012")).toBe("join_asked");
    expect(directs.at(-1)!.body).toContain("birth year");
    expect(await sendText(s, clock, maya, "Maya, 1996, 10012")).toBe("joined");
    expect((await memberRow("ntwrk", maya))!.age).toBe(29);

    const kid = newPhone();
    expect(await sendText(s, clock, kid, "hey")).toBe("join_asked");
    expect(await sendText(s, clock, kid, "Kid, born in 2012, moved to NYC in 2019")).toBe("under_age");
    expect(await sendText(s, clock, kid, "Kid, 1996, 10012")).toBe("under_age");
  }, T);

  test("exact 18-year boundary birth year fails closed and requires exact birthday; minor year is declined", async () => {
    const clock = new SimClock(START);
    const { s, directs } = createService(clock);
    await s.start();

    const boundary = newPhone();
    expect(await sendText(s, clock, boundary, "hi")).toBe("join_asked");
    expect(await sendText(s, clock, boundary, "Alex, 2008, 10012")).toBe("join_asked");
    expect(directs.at(-1)!.body).toContain("exact birthday");
    expect(await memberRow("ntwrk", boundary)).toBeUndefined();

    // Confirmed already turned 18 (Jan 15 2008 on Dec 22 2026) -> admitted cleanly!
    expect(await sendText(s, clock, boundary, "01/15/2008")).toBe("joined");
    expect((await memberRow("ntwrk", boundary))?.home_area).toBe("SoHo / NoHo");

    // Clearly minor birth year (2011) -> declined under 18+ launch policy, nothing stored
    const kid = newPhone();
    expect(await sendText(s, clock, kid, "hi")).toBe("join_asked");
    expect(await sendText(s, clock, kid, "Sam, 2011, 10012")).toBe("under_age");
    expect(directs.at(-1)!.body).toContain("at least 18");
    expect(directs.at(-1)!.body).not.toContain("at least 13");
    expect(await memberRow("ntwrk", kid)).toBeUndefined();
  }, T);

  test("ntwrk:sf sharedContext reports singlePlayer=false when SF lane matching is live", async () => {
    const clock = new SimClock(START);
    const { s } = createService(clock, ["career:sf"]);
    await s.start();
    const ryan = newPhone();
    expect(await sendText(s, clock, ryan, "hi")).toBe("join_asked");
    expect(await sendText(s, clock, ryan, "Ryan, 1980, Napa, CA")).toBe("joined");
    const ntwrkSf = (await memberRow("ntwrk", ryan))!;
    expect(ntwrkSf.home_city).toBe("sf");
    expect(ntwrkSf.home_area).toBe("Napa");
    const rtSf = s.runtimeFor("ntwrk", "sf")!;
    const ctx = await rtSf.sharedContext(ntwrkSf.id);
    expect(ctx?.singlePlayer).toBe(false);
  }, T);

  test("GET /ops/unmet-asks enforces staff auth and aggregates top unmet_ask events by city", async () => {
    const clock = new SimClock(START);
    const { s } = createService(clock);
    await s.start();

    // Unauthenticated request rejected
    const unauth = await s.fetch(new Request("http://127.0.0.1/ops/unmet-asks"));
    expect(unauth.status).toBe(401);

    // Seed unmet_ask events across two cities & topics (matching eventOf runtime row shape)
    const at = new Date(clock.now());
    await sql`insert into network.events (app_id, at, actor_type, actor_id, type, object_type, object_id, payload) values
      ('friendship', ${at}, 'agent', null, 'unmet_ask', 'member', 'm1', '{"memberId":"m1","city":"nyc","category":"activity","topic":"35mm indie movie night","reason":"request_none_yet"}'::jsonb),
      ('friendship', ${at}, 'agent', null, 'unmet_ask', 'member', 'm2', '{"memberId":"m2","city":"nyc","category":"activity","topic":"35mm indie movie night","reason":"request_none_yet"}'::jsonb),
      ('career', ${at}, 'agent', null, 'unmet_ask', 'member', 'm3', '{"memberId":"m3","city":"sf","category":"cofounder","topic":"rust hardware cofounder","reason":"empty_pool"}'::jsonb)`;

    const resAll = await s.fetch(new Request("http://127.0.0.1/ops/unmet-asks?days=14", {
      headers: { authorization: "Bearer adm-tok" },
    }));
    expect(resAll.status).toBe(200);
    const allBody = await resAll.json() as { ok: boolean; days: number; items: Array<{ app: string; city: string; topic: string; asks: number; uniqueMembers: number }> };
    expect(allBody.ok).toBe(true);
    expect(allBody.items[0]).toMatchObject({
      app: "friendship",
      city: "nyc",
      topic: "35mm indie movie night",
      asks: 2,
      uniqueMembers: 2,
    });

    const resSf = await s.fetch(new Request("http://127.0.0.1/ops/unmet-asks?days=14&city=sf", {
      headers: { authorization: "Bearer adm-tok" },
    }));
    expect(resSf.status).toBe(200);
    const sfBody = await resSf.json() as { ok: boolean; items: Array<{ city: string; topic: string; asks: number }> };
    expect(sfBody.items).toHaveLength(1);
    expect(sfBody.items[0]).toMatchObject({ city: "sf", topic: "rust hardware cofounder", asks: 1 });
  }, T);

  test("Daniel's exact signed-turn journey (hi -> Daniel, 1968, 94505 -> Skip -> live Q&A -> casual chat) + casual friends-and-work lane pick", async () => {
    const clock = new SimClock(START);
    const turnSecret = "synthetic-daniel-onboarding-turn-secret-20261222";
    const s = new NetworkService({
      url,
      clock,
      instance: "daniel-journey",
      log: () => {},
      env: { PLATFORM_ENV: "dev", NETWORK_ALLOW_MINORS: "0", SERVICE_TURN_SECRET: turnSecret, NETWORK_VOUCHING_MODE: "soft_priority_vouch" },
      networks: [
        { id: "ntwrk:nyc", matchingEnabled: false },
        { id: "ntwrk:sf", matchingEnabled: false },
        { id: "friendship:nyc", matchingEnabled: true },
        { id: "friendship:sf", matchingEnabled: true },
        { id: "love:nyc", matchingEnabled: true },
        { id: "love:sf", matchingEnabled: true },
        { id: "career:nyc", matchingEnabled: true },
        { id: "career:sf", matchingEnabled: true },
      ],
      devMatching: ["friendship:nyc", "friendship:sf", "love:nyc", "love:sf", "career:nyc", "career:sf"],
      tokens: "admin:adm-tok",
      webhookSecret: SECRET,
      network: { seed: 1 },
      adapter: () => new DryRunAdapter(() => {}),
    });
    open.push(s);
    await s.start();

    let seq = 0;
    const postSigned = async (from: string, text: string): Promise<TurnResponse> => {
      const id = `dan_${++seq}`;
      const payload: TurnRequest = {
        messageId: id,
        channel: "blooio",
        from,
        to: null,
        text,
        transport: "imessage",
        receivedAt: clock.now(),
      };
      const raw = JSON.stringify(payload);
      const headers = await svcSign(turnSecret, { method: "POST", path: TURN_PATH, id, body: raw, nowS: Math.floor(clock.now() / 1000) });
      const res = await s.fetch(new Request(`http://127.0.0.1${TURN_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: raw,
      }));
      expect(res.status).toBe(200);
      clock.advance(MINUTE);
      return res.json() as Promise<TurnResponse>;
    };

    const expectHandled = (res: TurnResponse) => {
      expect(res.outcome).toBe("handled");
      if (res.outcome !== "handled") throw new Error(`Expected handled turn, got ${res.outcome}`);
      return res;
    };

    // Seed a second Bay Area member first so Daniel's live stats reflect multiple real SF members (without leaking their name!).
    const ryan = newPhone();
    await postSigned(ryan, "hi");
    await postSigned(ryan, "Ryan, 1980, 94558");
    await postSigned(ryan, "friends and work");

    // 1. Daniel Turn 1: single warm bubble (NO ELIZA_NOTICE double legal wall!)
    const daniel = newPhone();
    const t1 = expectHandled(await postSigned(daniel, "hi"));
    expect(t1.replies).toHaveLength(1);
    expect(t1.replies[0]).not.toBe(ELIZA_NOTICE);
    expect(t1.replies[0]).toContain("Eliza");
    expect(t1.replies[0]).toContain("year born, and zip code");
    expect(t1.replies[0]).toContain("STOP");
    expect(t1.replies[0]).not.toMatch(/friends\.help|slop\.date|peon\.biz|Nothing changes for you/i);
    expect(styleViolations(t1.replies[0]!, { firstContact: true })).toEqual([]);

    // 2. Daniel Turn 2: clean conversational lane ask (ZERO sister-app URLs, ZERO duplicate carrier wall!)
    const t2 = expectHandled(await postSigned(daniel, "Daniel, 1968, 94505"));
    expect(t2.replies).toHaveLength(1);
    expect(t2.replies[0]).toContain("Hi Daniel, you’re in The Network.");
    expect(t2.replies[0]).toContain("friends, dating, work, or a mix");
    expect(t2.replies[0]).not.toMatch(/friends\.help|slop\.date|peon\.biz|Each app you pick|Message frequency varies|solo idea/i);
    expect(styleViolations(t2.replies[0]!)).toEqual([]);

    const danielRow = (await memberRow("ntwrk", daniel))!;
    expect(danielRow.home_city).toBe("sf");
    expect(danielRow.age).toBe(57);

    // 3. Daniel Turn 3: Skip -> warm honest Index-style welcome (ZERO "solo idea" dead end & no overpromise while 0 lanes on!)
    const t3 = expectHandled(await postSigned(daniel, "Skip"));
    expect(t3.replies).toHaveLength(1);
    expect(t3.replies[0]).toContain("no lane turned on yet");
    expect(t3.replies[0]).toContain("turn on friends, dating, or work");
    expect(t3.replies[0]).toContain("both sides say yes first");
    expect(t3.replies[0]).not.toContain("double opt-in");
    expect(t3.replies[0]).toContain("https://ntwrk.party/connect");
    expect(t3.replies[0]).not.toMatch(/solo idea|another service|friends\.help|slop\.date|peon\.biz/i);
    expect(styleViolations(t3.replies[0]!, { contactAllow: ["https://ntwrk.party/connect"] })).toEqual([]);

    // 4. Daniel Turn 4: Live Network Q&A ("how many people are in the network?") -> real counts, ZERO PII/names!
    const t4 = expectHandled(await postSigned(daniel, "how many people are in the network?"));
    expect(t4.replies).toHaveLength(1);
    expect(t4.replies[0]).toMatch(/\d+ active members overall/);
    expect(t4.replies[0]).toContain("the Bay Area");
    expect(t4.replies[0]).toMatch(/\bvouch\b/i);
    expect(t4.replies[0]).toContain("https://ntwrk.party");
    expect(t4.replies[0]).not.toMatch(/Ryan|Daniel/i);
    expect(styleViolations(t4.replies[0]!, { contactAllow: ["https://ntwrk.party"] })).toEqual([]);

    // 5. Daniel Turn 5: "how does this work?" -> clear human explanation
    const t5 = expectHandled(await postSigned(daniel, "how does this work?"));
    expect(t5.replies).toHaveLength(1);
    expect(t5.replies[0]).toContain("https://ntwrk.party/connect");
    expect(t5.replies[0]).toContain("see your profile");
    expect(t5.replies[0]).not.toMatch(/solo idea|PLAN FOR ME/i);
    expect(styleViolations(t5.replies[0]!, { contactAllow: ["https://ntwrk.party/connect"] })).toEqual([]);

    // 6. Daniel Turn 6: "how do I invite a friend?" -> plain-English vouch + share instructions
    const t6 = expectHandled(await postSigned(daniel, "how do I invite a friend?"));
    expect(t6.replies).toHaveLength(1);
    expect(t6.replies[0]).toContain("vouch +1...");
    expect(t6.replies[0]).toContain("https://ntwrk.party");
    expect(styleViolations(t6.replies[0]!, { contactAllow: ["https://ntwrk.party"] })).toEqual([]);

    // 7. Daniel Turn 7: Casual freeform chat after Skip -> goes straight to open chat, NO duplicate welcome wall!
    const t7 = await postSigned(daniel, "actually I'm down to meet some local friends for coffee or golf");
    expect(t7.outcome).toBe("open");
    if (t7.outcome !== "open") throw new Error("Expected open turn");
    expect(t7.context.singlePlayer).toBe(false);

    // 8. Casual natural-language lane pick ("friends and work") enrolls both friendship + career cleanly
    const odi = newPhone();
    await postSigned(odi, "hey");
    await postSigned(odi, "Odi, 1996, 10012");
    const lanePick = expectHandled(await postSigned(odi, "friends and work"));
    expect(lanePick.replies).toHaveLength(1);
    expect(lanePick.replies[0]).toContain("You're set for friends and work right here.");
    expect(lanePick.replies[0]).toContain("https://ntwrk.party/connect");
    expect(lanePick.replies[0]).not.toMatch(/friends\.help|slop\.date|peon\.biz|solo idea/i);
    expect(await memberRow("friendship", odi)).toBeDefined();
    expect(await memberRow("career", odi)).toBeDefined();
    expect(await memberRow("love", odi)).toBeUndefined();

    // 9. Signed 18+ age-refusal copy says "at least 18" (never "at least 13") under NETWORK_ALLOW_MINORS=0
    const minorSigned = newPhone();
    await postSigned(minorSigned, "hi");
    const minorRefusal = expectHandled(await postSigned(minorSigned, "Sam, 2011, 10012"));
    expect(minorRefusal.replies).toHaveLength(1);
    expect(minorRefusal.replies[0]).toContain("at least 18");
    expect(minorRefusal.replies[0]).not.toContain("at least 13");
    expect(await memberRow("ntwrk", minorSigned)).toBeUndefined();

    // 10. SKILL.md `join network <draft>` emits ONE single bubble on Turn 2 (no competing welcome/question wall, replyIds.length === 1)
    //     while still saving and learning the member's draft!
    const taylor = newPhone();
    const draftT1 = expectHandled(await postSigned(taylor, "join network Looking for coffee chats, climbing buddies, and product builders in SoHo."));
    expect(draftT1.replies).toHaveLength(1);
    expect(draftT1.replies[0]).toContain("Got your draft.");
    const draftT2 = expectHandled(await postSigned(taylor, "Taylor, 1994, 10012"));
    expect(draftT2.replies).toHaveLength(1);
    expect(draftT2.replyIds).toHaveLength(1);
    expect(draftT2.replies[0]).toContain("Hi Taylor, you’re in The Network — got your note.");
    expect(draftT2.replies[0]).toContain("friends, dating, work, or a mix");
    expect(draftT2.replies[0]).not.toContain("I'm the Network's agent");
    expect(draftT2.replies[0]).not.toContain("STOP");
    expect(styleViolations(draftT2.replies[0]!)).toEqual([]);
    const [taylorMembership] = await sql<{ about: string | null }[]>`
      select m.profile->>'about' as about from platform.memberships m
      join platform.phone_identities ph on ph.person_id = m.person_id
      where m.app_id = 'ntwrk' and ph.e164 = ${taylor}
    `;
    expect(taylorMembership?.about).toContain("climbing buddies");
  }, T);

  test("pre-signup Turn 2+ replies ('huh?', 'is it free?', 'what cities?', live LLM) never repeat Turn 1 verbatim", async () => {
    const clock = new SimClock(START);
    const { s, directs } = createService(clock);
    await s.start();

    const curious = newPhone();
    expect(await sendText(s, clock, curious, "hey")).toBe("join_asked");
    const turn1 = directs.at(-1)!.body;
    expect(turn1).toContain("Hey, I'm Eliza");

    // Turn 2 "huh?" must NOT copy-paste Turn 1 verbatim!
    expect(await sendText(s, clock, curious, "huh?")).toBe("join_asked");
    const turn2 = directs.at(-1)!.body;
    expect(turn2).not.toBe(turn1);
    expect(turn2).toContain("quick version");
    expect(turn2).not.toContain("Msg & data rates");
    expect(styleViolations(turn2)).toEqual([]);

    // Turn 3 "is it free?" answers price naturally
    expect(await sendText(s, clock, curious, "is it free?")).toBe("join_asked");
    const turn3 = directs.at(-1)!.body;
    expect(turn3).toContain("Totally free to join");
    expect(styleViolations(turn3)).toEqual([]);

    // Turn 4 "what cities?" answers cities naturally
    expect(await sendText(s, clock, curious, "what cities are you in?")).toBe("join_asked");
    const turn4 = directs.at(-1)!.body;
    expect(turn4).toContain("New York");
    expect(turn4).toContain("SF / Bay Area");
    expect(styleViolations(turn4)).toEqual([]);

    // Turn 5 "how many people?" gives live privacy-safe stats
    expect(await sendText(s, clock, curious, "how many people are in the network?")).toBe("join_asked");
    const turn5 = directs.at(-1)!.body;
    expect(turn5).toMatch(/live and (?:just getting started|growing)/i);
    expect(turn5).toContain("both sides say yes first");
    expect(turn5).not.toContain("double opt-in");
    expect(styleViolations(turn5)).toEqual([]);

    // Zero DB rows persisted before age check
    expect(await memberRow("ntwrk", curious)).toBeUndefined();

    // Live preJoinLlm integration + safety guardrail fallback (rejects sister domains & JSON)
    let llmOut = "Totally fair! Think of me as your text-only intro friend — double opt-in only, nothing public. Drop your first name, birth year, and zip if you want to try it.";
    const llmDirects: string[] = [];
    const sLlm = new NetworkService({
      url,
      clock,
      instance: "prejoin-llm",
      log: () => {},
      env: { PLATFORM_ENV: "dev", NETWORK_ALLOW_MINORS: "0" },
      networks: [{ id: "ntwrk:nyc", matchingEnabled: false }, { id: "friendship:nyc", matchingEnabled: true }],
      devMatching: ["friendship:nyc"],
      webhookSecret: SECRET,
      preJoinLlm: { chat: async () => llmOut },
      adapter: () => {
        const a = new DryRunAdapter(() => {});
        a.direct = async (_to, body) => { llmDirects.push(body); return "dry_run"; };
        return a;
      },
    });
    open.push(sLlm);
    await sLlm.start();

    const llmPhone = newPhone();
    expect(await sendText(sLlm, clock, llmPhone, "hey")).toBe("join_asked");
    expect(llmDirects.at(-1)!).toContain("Hey, I'm Eliza"); // Turn 1 always keeps 10DLC disclosure!

    expect(await sendText(sLlm, clock, llmPhone, "huh?")).toBe("join_asked");
    expect(llmDirects.at(-1)!).toContain("Think of me as your text-only intro friend");

    // Unsafe LLM reply naming slop.date gets rejected & falls back cleanly
    llmOut = "Check out slop.date for dating!";
    expect(await sendText(sLlm, clock, llmPhone, "wait really?")).toBe("join_asked");
    expect(llmDirects.at(-1)!).not.toContain("slop.date");
    expect(llmDirects.at(-1)!).toContain("No pressure at all");
  }, T);

  test("international/non-launch city joins cleanly in waitlist mode (logs /ops/unmet-asks) and dealbreakers save to profile + facets", async () => {
    const clock = new SimClock(START);
    const { s } = createService(clock);
    await s.start();

    // 1. Konstantin in Berlin joins cleanly in city-waitlist mode (not bounced at the door!)
    const konstantin = newPhone();
    expect(await sendText(s, clock, konstantin, "hi")).toBe("join_asked");
    expect(await sendText(s, clock, konstantin, "Konstantin, 1990, Berlin")).toBe("joined");
    const kMember = (await memberRow("ntwrk", konstantin))!;
    expect(kMember).toBeDefined();
    const kWelcome = (await outboundBodies(kMember.id)).at(-1)!;
    expect(kWelcome).toContain("Hi Konstantin, you’re in The Network");
    expect(kWelcome).toContain("Berlin");
    expect(kWelcome).toContain("expansion waitlist");
    expect(kWelcome).toContain("dealbreakers");
    expect(kWelcome).toContain("https://ntwrk.party/connect");
    expect(styleViolations(kWelcome, { contactAllow: ["https://ntwrk.party/connect"] })).toEqual([]);

    // 2. Berlin shows up automatically in GET /ops/unmet-asks!
    const unmetRes = await s.fetch(new Request("http://127.0.0.1/ops/unmet-asks?days=14&city=berlin", {
      headers: { authorization: "Bearer adm-tok" },
    }));
    expect(unmetRes.status).toBe(200);
    const unmetBody = await unmetRes.json() as { ok: boolean; items: Array<{ city: string; category: string; topic: string; asks: number }> };
    expect(unmetBody.items).toEqual([
      expect.objectContaining({
        city: "berlin",
        category: "city_waitlist",
        topic: "City expansion: Berlin",
        asks: 1,
      }),
    ]);

    // 3. Kelly's dealbreakers save cleanly into profile + network.facets and appear in SHOW MY NETWORK PROFILE
    expect(await sendText(s, clock, konstantin, "Dealbreakers: no smokers, loud clubs, small talk")).toBe("handled");
    const dbReply = (await outboundBodies(kMember.id)).at(-1)!;
    expect(dbReply).toContain("saved your dealbreakers");
    expect(dbReply).toContain("no smokers");
    expect(styleViolations(dbReply)).toEqual([]);

    expect(await sendText(s, clock, konstantin, "SHOW MY NETWORK PROFILE")).toBe("handled");
    const prof = (await outboundBodies(kMember.id)).at(-1)!;
    expect(prof).toContain("Konstantin · 35 · Berlin (waitlist)");
    expect(prof).toContain("Dealbreakers: no smokers, loud clubs, small talk");

    // Verify boundary facets were written under FORCE RLS for the match judge
    const facetRows = await s.runtimeFor("ntwrk")!.scoped(tx => tx<{ kind: string; value: string }[]>`
      select kind, value from network.facets where app_id = 'ntwrk' and member_id = ${kMember.id} and kind = 'boundary' order by value asc
    `);
    expect(facetRows.map(r => r.value)).toEqual(["loud clubs", "no smokers", "small talk"]);
  }, T);

  test("soft_priority_vouch turns off cold growth pings and handles friend invites in one clean step without SKILL.md#invite or CONFIRM INVITE", async () => {
    const clock = new SimClock(Date.UTC(2026, 3, 18, 16, 0));
    const s = new NetworkService({
      url,
      clock,
      vouchingMode: "soft_priority_vouch",
      adapter: () => new DryRunAdapter(() => {}),
      networks: [
        { id: "ntwrk:nyc", matchingEnabled: false },
        { id: "friendship:nyc", matchingEnabled: true },
      ],
      network: { seed: 11 },
      tokens: "admin:adm-tok",
      webhookSecret: SECRET,
      env: { PLATFORM_ENV: "dev" },
      log: () => {},
    });
    open.push(s);
    await s.start();

    // Cold growth pings and all unsolicited non-match proactive nags are off by default in soft_priority_vouch launch mode.
    const ntwrkOpts = (s.runtimeFor("ntwrk")!.net as unknown as { opts: { growth: boolean; quietProactive: boolean } }).opts;
    expect(ntwrkOpts.growth).toBe(false);
    expect(ntwrkOpts.quietProactive).toBe(true);

    // Even if legacy deferred interview/growth/reengage/checkin/worthwhile items existed in stored state, tick drops them silently.
    const ntwrkNet = s.runtimeFor("ntwrk")!.net as unknown as {
      deferred: Array<{ memberId: string; body: string; meta: { type: string; proactive?: boolean }; kind: string; o: Record<string, unknown> }>;
      tick: (now: number) => Promise<void>;
    };
    const phone = newPhone();
    expect(await sendText(s, clock, phone, "hi")).toBe("join_asked");
    expect(await sendText(s, clock, phone, "Nubs, 1995, 10001")).toBe("joined");
    expect(await sendText(s, clock, phone, "friends")).toBe("handled");
    const member = (await memberRow("ntwrk", phone))!;
    const beforeCount = (await outboundBodies(member.id)).length;
    ntwrkNet.deferred.push(
      { memberId: member.id, body: "What's your zip code or neighborhood?", meta: { type: "question" }, kind: "interview", o: {} },
      { memberId: member.id, body: "Who else should be here?", meta: { type: "growth_ask" }, kind: "growth", o: {} },
      { memberId: member.id, body: "Still around?", meta: { type: "question" }, kind: "reengage", o: {} },
      { memberId: member.id, body: "Still want me looking?", meta: { type: "question", proactive: true }, kind: "info", o: { hook: { t: "standing_renewal", key: "learned:d1", deadline: clock.now() + 86_400_000 } } },
      { memberId: member.id, body: "No match yet", meta: { type: "info" }, kind: "info", o: { hook: { t: "empty_intent", intentId: "i1", statedAt: clock.now(), searchDay: "2026-04-19", reason: "no_candidates" } } },
      { memberId: member.id, body: "Make this a regular crew?", meta: { type: "crew_offer" }, kind: "info", o: { hook: { t: "crew_offer", crewId: "c1" } } },
    );
    await ntwrkNet.tick(clock.now() + 24 * 60 * 60 * 1000);
    expect(ntwrkNet.deferred.length).toBe(0);
    expect((await outboundBodies(member.id)).length).toBe(beforeCount);

    // Asking to invite Shaw answers immediately in 1 step with a clean human link (never interrogation / CONFIRM INVITE / SKILL.md#invite)
    expect(await sendText(s, clock, phone, "Invite my friend Shaw")).toBe("handled");
    const invReply = (await outboundBodies(member.id)).at(-1)!;
    expect(invReply).toContain("Shaw");
    expect(invReply).toContain("https://ntwrk.party");
    expect(invReply).toContain('"vouch"');
    expect(invReply).not.toContain("VOUCH");
    expect(invReply).not.toContain("How long and how well");
    expect(invReply).not.toContain("CONFIRM INVITE");
    expect(invReply).not.toContain("SKILL.md#invite=");

    // Stale CONFIRM INVITE from an older session also resolves cleanly without SKILL.md#invite=
    expect(await sendText(s, clock, phone, "CONFIRM INVITE")).toBe("handled");
    const confirmReply = (await outboundBodies(member.id)).at(-1)!;
    expect(confirmReply).toContain("https://ntwrk.party");
    expect(confirmReply).not.toContain("SKILL.md#invite=");
  }, T);
});
