// spec/lineRouting.md, "Story: Reach the groups I joined from The Network"
// spec/memberRequest.md, "A member who lacks their own identity check hears about it once"
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { DAY, HOUR, MINUTE, SimClock, type AppId } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, TURN_RECEIPT_PATH, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { simulatedServiceJudge } from "../../engine/src/reviewJudge.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { signStripeIdentityWebhookPayload, STRIPE_IDENTITY_START_PATH, STRIPE_IDENTITY_WEBHOOK_PATH } from "../service/stripe-identity.ts";
import { styleViolations } from "../src/copy.ts";
import { START } from "./mini.ts";

const T = 600_000;
const SECRET = "synthetic-shared-groups-turn-secret-20261229";
const LINK = "https://ntwrk.party/connect?check=id";
const LANES = ["friendship:nyc", "love:nyc", "career:nyc"];
const CHECK_SESSION = "vs_shared_groups_fixture";
const CHECK_ENV = { STRIPE_SECRET_KEY: "sk_test_fixture", STRIPE_IDENTITY_WEBHOOK_SECRET: "whsec_fixture" };
const STATEMENT = "I love climbing and bouldering in Greenpoint. I'm free Tuesday evenings. One-on-one is good.";

interface StoredMember { id: string; stage: string; area?: string; learned: { interests: string[]; skills: string[]; desires: [string, number][]; redLines?: string[] }; availability?: { tags: string[] }[]; appTags?: { tag: string }[]; identityCheckToldAt?: number }

let url: string;
let sql: SQL;
let seq = 0;
const open: NetworkService[] = [];

async function world(o: { env?: Record<string, string>; matching?: string[]; judged?: boolean } = {}) {
  const clock = new SimClock(START);
  const s = new NetworkService({
    url, clock, instance: `shared-groups-${++seq}`, log: () => {}, photoStorage: null,
    env: { PLATFORM_ENV: "dev", NETWORK_ALLOW_MINORS: "0", SERVICE_TURN_SECRET: SECRET, ...o.env },
    networks: [{ id: "ntwrk:nyc", matchingEnabled: false }, ...LANES.map(id => ({ id, matchingEnabled: true }))],
    devMatching: o.matching ?? LANES, tokens: "admin:adm-tok", network: { seed: 1 },
    publicApi: { minStartMs: 0, minVerifyMs: 0, otp: { name: "fake", send: async () => ({ code: "123456" }) } },
    stripeIdentityFetch: (async () => Response.json({ id: CHECK_SESSION, status: "requires_input", url: `https://verify.example.test/${CHECK_SESSION}` })) as typeof fetch,
    ...(o.judged ? { reviewJudge: simulatedServiceJudge({ exceptions: false }) } : {}), adapter: () => new DryRunAdapter(() => {}),
  });
  open.push(s);
  await s.start();
  const post = async (path: string, id: string, payload: unknown) => {
    const body = JSON.stringify(payload);
    const headers = { "content-type": "application/json", ...await svcSign(SECRET, { method: "POST", path, id, body, nowS: Math.floor(clock.now() / 1000) }) };
    const res = await s.fetch(new Request(`http://127.0.0.1${path}`, { method: "POST", headers, body }));
    expect(res.status).toBe(200);
    return res.json();
  };
  const phone = `+1917555${String(3000 + ++seq).padStart(4, "0")}`;
  const say = async (text: string, from = phone): Promise<string[]> => {
    const messageId = `sg_${++seq}`;
    const turn = await post(TURN_PATH, messageId, { messageId, channel: "blooio", from, to: null, text, transport: "imessage", receivedAt: clock.now() } satisfies TurnRequest) as TurnResponse;
    if (turn.outcome === "handled" && turn.replyIds.length) await post(TURN_RECEIPT_PATH, `${messageId}:receipt`, { channel: "blooio", messageId, replyIds: turn.replyIds, outcome: "accepted", historyRecorded: true, providerMessageIds: turn.replyIds.map((_, n) => `${messageId}-${n}`) });
    clock.advance(MINUTE);
    return turn.outcome === "handled" ? turn.replies : [];
  };
  const join = async (name: string, groups: string, from = phone) => { await say("hello", from); await say(`${name}, 1994, 11222`, from); return say(groups, from); };
  const idOf = async (app: AppId, from = phone) => (await sql<{ id: string }[]>`select m.id from network.members m join platform.phone_identities p on p.person_id = m.person_id where m.app_id = ${app} and p.e164 = ${from}`)[0]?.id;
  const stored = async (app: AppId, from = phone): Promise<StoredMember | undefined> => {
    const id = await idOf(app, from);
    const [row] = await sql<{ state: { members: StoredMember[] } }[]>`select state from network.network_state where id = ${`${app}:nyc`}`;
    return row?.state.members.find(m => m.id === id);
  };
  /** Everything one group holds about the person: its state, facts, tags and texts. */
  const everything = async (app: AppId, from = phone) => {
    const id = await idOf(app, from) ?? "none";
    const rows = await Promise.all([
      sql`select kind, value, tags from network.facets where app_id = ${app} and member_id = ${id}`, sql`select tag_id from network.entity_tags where app_id = ${app} and member_id = ${id}`,
      sql`select body from network.messages where app_id = ${app} and member_id = ${id}`, sql`select type, payload from network.events where app_id = ${app} and payload::text like ${`%${id}%`}`,
      sql`select profile from platform.memberships where app_id = ${app} and member_id = ${id}`,
    ]);
    return JSON.stringify([await stored(app, from) ?? null, ...rows]).toLowerCase();
  };
  const texts = async (app: AppId, direction: string, from = phone) =>
    (await sql<{ body: string }[]>`select body from network.messages where app_id = ${app} and member_id = ${await idOf(app, from) ?? "none"} and direction = ${direction} order by ts, id`).map(r => r.body);
  /** Who the introductions that wait for review are about. */
  const inReview = async () => (await sql<{ member_id: string }[]>`select p.member_id from network.opportunities o join network.participations p on p.app_id = o.app_id and p.opportunity_id = o.id
    where o.app_id = 'friendship' and o.state = 'IN_REVIEW' and p.role = 'participant' order by p.member_id`).map(r => r.member_id);
  const check = async (from = phone, result: "pass" | "fail" = "pass") => {
    for (const kind of ["age", "liveness"]) {
      const res = await s.fetch(new Request(`http://127.0.0.1/apps/friendship/members/${encodeURIComponent((await idOf("friendship", from))!)}/verify?city=nyc`, { method: "POST",
        headers: { authorization: "Bearer adm-tok", "content-type": "application/json" }, body: JSON.stringify({ check: kind, result, note: "Fixture check" }) }));
      expect(res.status).toBe(200);
    }
  };
  /** What the page behind the link does: sign in with the phone, start the check, and the result of the check comes back. */
  const checkFromLink = async () => {
    const site = (path: string, body: unknown, cookie?: string) => s.publicFetch(new Request(`http://localhost:5101${path}`, { method: "POST",
      headers: { host: "localhost:5101", origin: "http://localhost:5101", "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) }));
    await site("/api/auth/otp/start", { phone });
    const cookie = (await site("/api/auth/otp/verify", { phone, code: "123456" })).headers.getSetCookie()[0]!.split(";")[0]!;
    const started = await (await site(STRIPE_IDENTITY_START_PATH, { returnUrl: "https://ntwrk.party/connect?check=done" }, cookie)).json() as { url: string };
    const event = JSON.stringify({ id: "evt_shared_groups", type: "identity.verification_session.verified",
      data: { object: { id: CHECK_SESSION, status: "verified", metadata: {}, verified_outputs: { dob: { year: 1994, month: 3, day: 4 } } } } });
    const res = await s.fetch(new Request(`http://127.0.0.1${STRIPE_IDENTITY_WEBHOOK_PATH}`, { method: "POST", body: event,
      headers: { "content-type": "application/json", "stripe-signature": signStripeIdentityWebhookPayload(event, CHECK_ENV.STRIPE_IDENTITY_WEBHOOK_SECRET, Math.floor(clock.now() / 1000)) } }));
    expect(res.status).toBe(200);
    return started.url;
  };
  const friend = async (name: string, checked: boolean) => {
    const from = `+1646555${String(3000 + ++seq).padStart(4, "0")}`;
    for (const t of ["friends.help", `${name}, 1995, 11211`, "Climbing, ramen and film cameras. Free Tuesday evenings. One-on-one is good."]) await say(t, from);
    if (checked) await check(from);
    return from;
  };
  return { s, clock, phone, say, join, idOf, stored, everything, texts, inReview, check, checkFromLink, friend };
}

describe.skipIf(!pgAvailable)("what a member says on the shared line reaches the groups they joined (Postgres)", () => {
  beforeAll(async () => { url = await migratedDb("shared_groups"); sql = new SQL({ url, max: 2 }); }, T);
  afterEach(async () => {
    for (const s of open.splice(0)) await s.close().catch(() => {});
    await sql.unsafe("truncate platform.people, platform.memberships, network.members, network.network_state cascade");
  });
  afterAll(async () => { await sql?.close(); await dropDb(url); });

  test("hello, friends, a few words and a request: friends knows them, answers, and finds the partner once both are checked", async () => {
    const w = await world();
    const sam = await w.friend("Sam", true);
    await w.join("Jordan", "friends");
    expect(await w.stored("friendship")).toMatchObject({ stage: "active", learned: { interests: [] } });

    const reply = await w.say(STATEMENT);
    expect(reply.join(" ")).toContain("that's plenty to go on");
    const known = (await w.stored("friendship"))!;
    expect(known.learned.interests).toEqual(["climbing"]);
    expect(known.area).toBe("Greenpoint");
    expect(known.availability?.flatMap(a => a.tags)).toEqual(["evening:Tue"]);
    expect(await w.texts("friendship", "outbound")).toEqual([]);
    expect(await w.texts("friendship", "inbound")).toEqual([]);

    await w.check();
    expect(await w.say("Find me a climbing partner.")).toEqual([expect.stringContaining("I'll check with a couple of people")]);
    expect(await w.texts("friendship", "inbound")).toEqual(["Find me a climbing partner."]);
    expect(await w.inReview()).toEqual([await w.idOf("friendship"), await w.idOf("friendship", sam)].sort());

    expect(await w.say("I also like board games and pottery")).toEqual([]);
    expect((await w.stored("friendship"))!.learned.interests.sort()).toEqual(["board_games", "ceramics", "climbing"]);
  }, T);

  test("a request without the word find goes to the group too, and with matching off the group says that it waits", async () => {
    const w = await world({ matching: [] });
    await w.join("Jordan", "friends");
    await w.say(STATEMENT);
    expect((await w.say("I'm looking for a climbing partner"))[0]).toContain("I'll keep your request open");
    expect(await w.texts("friendship", "inbound")).toEqual(["I'm looking for a climbing partner"]);
    expect((await w.stored("friendship"))!.learned.desires.map(d => d[0])).toEqual(["climbing_partner"]);
  }, T);

  test("dating words reach dating only, work words reach work only, and the first dating request asks who to look for", async () => {
    const w = await world();
    await w.join("Nina", "dating and work");
    await w.say("I'm a lesbian looking for women, 30 to 38. I love cooking and live jazz. I'm a product designer looking for freelance gigs.");
    const love = (await w.stored("love"))!, career = (await w.stored("career"))!;
    expect(love.appTags!.map(t => t.tag)).toEqual(expect.arrayContaining(["romance:seeks:woman", "romance:age:30-38", "love:orientation:lesbian"]));
    expect(love.learned.interests).toEqual(expect.arrayContaining(["cooking", "jazz"]));
    expect(love.learned.skills).toEqual([]);
    expect(career.learned.skills).toEqual(["design"]);
    expect(career.learned.interests).toEqual(expect.arrayContaining(["cooking", "jazz"]));
    await w.say("Looking for a girlfriend who loves dogs. Someone who is into yoga.");
    expect((await w.stored("love"))!.learned.interests).toEqual(expect.arrayContaining(["dogs", "yoga"]));
    const work = await w.everything("career");
    for (const word of ["lesbian", "women", "woman", "romance", "girlfriend", "dogs", "yoga", "30-38"]) expect(work, word).not.toContain(word);
    expect(await w.everything("love")).not.toMatch(/freelance|designer|"design"|gig/);

    await w.say("Can you find me a freelance designer to work with?");
    expect(await w.texts("career", "inbound")).toEqual(["Can you find me a freelance designer to work with?"]);
    expect(await w.everything("love")).not.toMatch(/freelance|designer/);
  }, T);

  test("a dating member who said nothing about who they want to meet is asked for it when they ask for a date", async () => {
    const w = await world();
    await w.join("Hana", "dating");
    await w.say("I love cooking and live jazz");
    expect((await w.say("Find me a date."))[0]).toContain("who are you hoping to meet");
    await w.say("I'm a woman looking for men, 30 to 38");
    expect((await w.stored("love"))!.appTags!.map(t => t.tag)).toEqual(expect.arrayContaining(["romance:is:woman", "romance:seeks:man"]));
  }, T);

  test("a group the person did not join gets nothing, and its requests stay with The Network", async () => {
    const w = await world();
    await w.join("Jordan", "friends");
    await w.say("I'm a gay man looking for a boyfriend. I'm a nurse looking for a new job. I love climbing.");
    await w.say("Find me a date.");
    expect(await w.idOf("love")).toBeUndefined();
    expect(await w.idOf("career")).toBeUndefined();
    expect((await w.stored("friendship"))!.learned).toMatchObject({ interests: ["climbing"], skills: [], desires: [] });
    expect(await w.everything("friendship")).not.toMatch(/gay|boyfriend|nurse|\bjob\b|romance|date/);
    expect(await w.texts("friendship", "inbound")).toEqual([]);
  }, T);

  test("a group that the person turned off learns nothing more", async () => {
    const w = await world();
    await w.join("Jordan", "friends and work");
    await w.say("turn off friends");
    await w.say(STATEMENT);
    await w.say("Find me a climbing partner.");
    expect((await w.stored("friendship"))!.learned.interests).toEqual([]);
    expect(await w.texts("friendship", "inbound")).toEqual([]);
    expect((await w.stored("career"))!.learned.interests).toEqual(["climbing"]);
  }, T);

  test("a group joined later starts with the general interests and nothing private", async () => {
    const w = await world();
    await w.join("Jordan", "friends");
    await w.say("I love climbing. I also play chess.");
    await w.say("Between us, I love salsa dancing.");
    await w.say("I'm a gay man who loves dogs");
    await w.say("turn on work");
    const facts = await sql<{ value: string }[]>`select value from network.facets where app_id = 'career' and member_id = ${(await w.idOf("career"))!} and kind = 'interest' order by value`;
    expect(facts.map(f => f.value)).toEqual(["chess", "climbing"]);
    expect(await w.everything("career")).not.toMatch(/salsa|danc|gay|\bman\b|dogs/);
    expect(await w.everything("friendship")).not.toMatch(/salsa|danc|gay|dogs/);
  }, T);

  test("the note that came with the join reaches the groups that the person then picks", async () => {
    const w = await world();
    await w.say("join network I love climbing and photography. I want to meet product builders for my startup.");
    await w.say("Taylor, 1994, 11222");
    await w.say("friends");
    const facts = async (app: AppId) => (await sql<{ value: string }[]>`select value from network.facets where app_id = ${app} and member_id = ${(await w.idOf(app))!} and kind = 'interest' order by value`).map(f => f.value);
    expect(await facts("friendship")).toEqual(["climbing", "photography"]);
    await w.say("remove tag photography");
    await w.say("I also like chess. I love specialty coffee.");
    await w.say("turn on dating");
    expect(await facts("friendship")).toEqual(["climbing"]);
    expect(await facts("love")).toEqual(["chess", "climbing", "coffee"]);
  }, T);

  test("a removed interest leaves every group, and a fact made private stays out of them", async () => {
    const w = await world();
    await w.join("Jordan", "friends and work");
    await w.say("I love climbing, chess and board games.");
    expect((await w.stored("friendship"))!.learned.interests.sort()).toEqual(["board_games", "chess", "climbing"]);
    await w.say("remove tag climbing");
    for (const app of ["friendship", "career"] as const) expect((await w.stored(app))!.learned.interests.sort(), app).toEqual(["board_games", "chess"]);

    const page = (await w.say("show my facts"))[0]!;
    const number = /(\d+)\. \S+ · chess/.exec(page)![1]!;
    const prompt = (await w.say(`set fact scope ${number} to private`))[0]!;
    await w.say(/CONFIRM FACT EDIT \S+?(?=[,.\s])/.exec(prompt)![0]);
    for (const app of ["friendship", "career"] as const) expect((await w.stored(app))!.learned.interests, app).toEqual(["board_games"]);
    await w.say("I play chess on Sundays");
    await w.say("Forget that I like climbing");
    await w.say("turn on dating");
    for (const app of ["friendship", "career", "love"] as const) expect(await w.everything(app), app).not.toMatch(/chess|climbing/);
    expect(await w.everything("love")).toContain("board games");
  }, T);

  test("a member under 18, a member on a safety hold and a member who sent STOP pass nothing on", async () => {
    const w = await world();
    await w.join("Jordan", "friends");
    await w.say("STOP");
    await w.say(STATEMENT);
    await w.say("Find me a climbing partner.");
    expect((await w.stored("friendship"))!.learned.interests).toEqual([]);
    const [person] = await sql<{ person_id: string }[]>`select person_id from platform.phone_identities where e164 = ${w.phone}`;
    const saidFacts = async () => (await sql<{ value: string }[]>`select value from network.facets where member_id = ${(await w.idOf("ntwrk"))!} and provenance = 'said' order by value`).map(f => f.value);
    expect(await w.s.submitProfile(person!.person_id, "ntwrk", w.phone, STATEMENT), "the words of an assistant after STOP").toBe("not_member");
    expect(await saidFacts()).toEqual([]);
    await w.say("START");
    expect(await w.s.submitProfile(person!.person_id, "ntwrk", w.phone, STATEMENT)).toBe("accepted");
    expect(await saidFacts()).toEqual(["climbing"]);
    expect((await w.stored("friendship"))!.learned.interests, "START resumes The Network, and the group stays stopped").toEqual([]);

    const young = "+17185553999";
    await w.join("Alex", "friends", young);
    await w.say("Actually I'm 15", young);
    await w.say(STATEMENT, young);
    await w.say("Find me a climbing partner.", young);
    expect((await w.stored("friendship", young))?.learned.interests ?? []).toEqual([]);
    expect(await w.texts("friendship", "inbound", young)).toEqual([]);

    const held = "+17185553998";
    await w.join("Robin", "friends", held);
    await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at) select person_id, 'ntwrk', gen_random_uuid(), now() from platform.phone_identities where e164 = ${held}`;
    await w.say(STATEMENT, held);
    expect((await w.stored("friendship", held))!.learned.interests).toEqual([]);
  }, T);

  test("after the group answers a request, the conversation is back with The Network until the group writes again", async () => {
    const w = await world({ judged: true });
    const sam = await w.friend("Sam", true);
    await w.join("Jordan", "friends");
    await w.say(STATEMENT);
    await w.check();
    await w.say("Find me a climbing partner.");
    await w.say("How many people are in the network?");
    expect((await w.texts("ntwrk", "inbound")).at(-1)).toBe("How many people are in the network?");
    expect((await w.texts("ntwrk", "outbound")).at(-1)).toContain("The Network is live");
    const jordan = () => w.texts("friendship", "outbound");
    for (let hour = 0; hour < 48 && !(await jordan()).some(t => /which works/i.test(t)); hour++) {
      await w.s.reviewJudgeTick();
      w.clock.advance(HOUR);
      await w.s.tick();
      if ((await w.texts("friendship", "outbound", sam)).some(t => /which works/i.test(t)) && !(await w.texts("friendship", "inbound", sam)).includes("Yes, that works for me.")) await w.say("Yes, that works for me.", sam);
    }
    expect((await jordan()).at(-1)).toMatch(/which works/i);
    await w.say("Yes, that works for me.");
    expect((await w.texts("friendship", "inbound")).at(-1)).toBe("Yes, that works for me.");
  }, T);

  test("with matching off, a group joined from The Network sends nothing by itself", async () => {
    const w = await world({ matching: [], env: CHECK_ENV });
    await w.friend("Sam", true);
    await w.join("Jordan", "friends and dating");
    await w.say(STATEMENT);
    const count = async () => Number((await sql`select count(*)::int as n from network.messages where direction = 'outbound' and app_id in ('friendship', 'love')`)[0]!.n);
    const before = await count();
    for (let day = 0; day < 4; day++) { w.clock.advance(DAY); await w.s.tick(); }
    expect(await count()).toBe(before);
  }, T);

  test("a report still goes to the app where they met, and is no request and no fact", async () => {
    const w = await world();
    await w.join("Jordan", "friends");
    expect((await w.say("Report Sam, he keeps sending me climbing pics"))[0]).toContain("couldn't match that name");
    expect((await w.stored("friendship"))!.learned.interests).toEqual([]);
  }, T);

  test("the missing identity check is named once, with the link, and only to the person who asked", async () => {
    const w = await world({ env: CHECK_ENV });
    const sam = await w.friend("Sam", true);
    await w.join("Jordan", "friends");
    await w.say(STATEMENT);
    const told = await w.say("Find me a climbing partner.");
    expect(told).toHaveLength(1);
    expect(told[0]).toContain(LINK);
    expect(told[0]).toContain("photo of your ID and a selfie");
    expect(told[0]).not.toMatch(/—|Sam|Got it|On it/);
    expect(styleViolations(told[0]!, { contactAllow: [LINK] })).toEqual([]);
    expect(await w.inReview()).toEqual([]);

    w.clock.advance(2 * HOUR);
    expect((await w.say("Find me a climbing partner.")).join(" ")).not.toContain("check=id");
    const before = await w.texts("friendship", "outbound");
    for (let day = 0; day < 3; day++) { w.clock.advance(DAY); await w.s.tick(); }
    expect((await w.texts("friendship", "outbound")).slice(before.length).join(" ")).not.toMatch(/check=id|didn't come together/);
    expect((await w.texts("friendship", "outbound", sam)).join(" ")).not.toContain("check=id");

    expect(await w.checkFromLink()).toBe(`https://verify.example.test/${CHECK_SESSION}`);
    expect((await w.say("Find me a climbing partner.")).join(" ")).toContain("I'll check with a couple of people");
    expect(await w.inReview()).toEqual([await w.idOf("friendship"), await w.idOf("friendship", sam)].sort());
  }, T);

  test("no check link when the service cannot start one, when the check failed, or for a person who passed it", async () => {
    const w = await world();
    await w.friend("Sam", true);
    await w.join("Jordan", "friends");
    await w.say(STATEMENT);
    expect((await w.say("Find me a climbing partner.")).join(" ")).toContain("I couldn't find someone");

    const v = await world({ env: CHECK_ENV });
    const failed = "+17185553001";
    await v.join("Kit", "friends", failed);
    await v.say(STATEMENT, failed);
    await v.check(failed, "fail");
    expect((await v.say("Find me a climbing partner.", failed)).join(" ")).not.toContain("check=id");
  }, T);

  test("one unchecked member does not end the request of a checked member, and is never named", async () => {
    const w = await world({ env: CHECK_ENV });
    const sam = await w.friend("Sam", true);
    await w.join("Jordan", "friends");
    await w.say(STATEMENT);
    const asker = await w.friend("Maya", true);
    const replies = await w.say("Find me a climbing partner.", asker);
    expect(replies.join(" ")).toContain("I'll check with a couple of people");
    expect(replies.join(" ")).not.toMatch(/Jordan|check=id/);
    expect(await w.inReview()).toEqual([await w.idOf("friendship", asker), await w.idOf("friendship", sam)].sort());
  }, T);
});
