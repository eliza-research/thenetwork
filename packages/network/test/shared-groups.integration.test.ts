// spec/lineRouting.md, "Story: Reach the groups I joined from The Network"
// Explicit "add tag <interest>" group sharing & zero-about-copy privacy tests (Option B on #30339).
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
  const entityTags = async (app: AppId, from = phone) => {
    const id = await idOf(app, from) ?? "none";
    return (await sql<{ tag_id: string }[]>`select tag_id from network.entity_tags where app_id = ${app} and member_id = ${id} and entity_type = 'member' order by tag_id`).map(r => r.tag_id);
  };
  const aboutOf = async (app: AppId, from = phone) => {
    const id = await idOf(app, from) ?? "none";
    const [row] = await sql<{ about: string | null }[]>`select profile->>'about' as about from platform.memberships where app_id = ${app} and member_id = ${id}`;
    return row?.about ?? null;
  };
  /** Everything one group holds about the person: its state, facts, tags, messages and membership profile. */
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
  return { s, clock, phone, say, join, idOf, stored, entityTags, aboutOf, everything, texts, inReview, check, checkFromLink, friend };
}

describe.skipIf(!pgAvailable)("explicit add-tag group sharing and main-line/about privacy (Postgres)", () => {
  beforeAll(async () => { url = await migratedDb("shared_groups"); sql = new SQL({ url, max: 2 }); }, T);
  afterEach(async () => {
    for (const s of open.splice(0)) await s.close().catch(() => {});
    await sql.unsafe("truncate platform.people, platform.memberships, network.members, network.network_state cascade");
  });
  afterAll(async () => { await sql?.close(); await dropDb(url); });

  test("free-text main-line chat (health, immigration, dating, work, hobbies) NEVER leaks into joined groups", async () => {
    const w = await world();
    const enrolled = await w.join("Jordan", "friends, dating and work");
    expect(enrolled.join(" ")).toContain('add tag climbing');

    await w.say("I love climbing and bouldering in Greenpoint. I'm taking medication for my chronic health condition and waiting on my immigration visa.");
    await w.say("Soy gay y busco novio. I'm a lesbian looking for women, 30 to 38.");
    await w.say("I'm a product designer looking for freelance gigs. I'm really into pottery.");

    for (const app of ["friendship", "love", "career"] as const) {
      const state = (await w.stored(app))!;
      expect(state.learned.interests, app).toEqual([]);
      expect(state.learned.skills, app).toEqual([]);
      expect(await w.entityTags(app), app).toEqual([]);
      const dump = await w.everything(app);
      for (const leaked of ["climbing", "bouldering", "medication", "chronic", "immigration", "visa", "gay", "novio", "lesbian", "freelance", "designer", "pottery", "ceramics"]) {
        expect(dump, `${app} leaked "${leaked}"`).not.toContain(leaked);
      }
    }
  }, T);

  test("about notes from join drafts or submitProfile NEVER copy into other joined groups", async () => {
    const w = await world();
    const privateBio = "Recovering from knee surgery, on an H-1B visa, loves specialty coffee and climbing.";
    await w.say(`join network ${privateBio}`);
    await w.say("Taylor, 1994, 11222");
    await w.say("friends and work");

    expect(await w.aboutOf("ntwrk")).toContain("knee surgery");
    expect(await w.aboutOf("friendship")).toBeNull();
    expect(await w.aboutOf("career")).toBeNull();
    for (const app of ["friendship", "career"] as const) {
      const dump = await w.everything(app);
      for (const word of ["knee", "surgery", "h-1b", "visa", "coffee", "climbing"]) {
        expect(dump, `${app} leaked about word "${word}"`).not.toContain(word);
      }
    }

    const [person] = await sql<{ person_id: string }[]>`select person_id from platform.phone_identities where e164 = ${w.phone}`;
    expect(await w.s.submitProfile(person!.person_id, "ntwrk", w.phone, "Private therapy update and salsa dancing.")).toBe("accepted");
    await w.say("turn on dating");
    for (const app of ["friendship", "career", "love"] as const) {
      expect(await w.aboutOf(app), app).toBeNull();
      const dump = await w.everything(app);
      expect(dump, app).not.toMatch(/therapy|salsa|surgery|h-1b|visa/);
    }
  }, T);

  test("explicit 'add tag <interest>' shares compatible tags to joined groups, routes requests, and matches once checked", async () => {
    const w = await world();
    const sam = await w.friend("Sam", true);
    await w.join("Jordan", "friends and work");
    expect(await w.stored("friendship")).toMatchObject({ stage: "active", learned: { interests: [] } });

    const addedClimb = await w.say("add tag climbing");
    expect(addedClimb.join(" ")).toContain("Added tag: climbing.");
    expect((await w.stored("friendship"))!.learned.interests).toEqual(["climbing"]);
    expect(await w.entityTags("friendship")).toEqual(["interest:climbing"]);
    // Hire lane ontology keeps leisure interests out of career, while allowing explicit skills.
    expect((await w.stored("career"))!.learned.interests).toEqual([]);
    expect(await w.entityTags("career")).toEqual([]);

    const addedDesign = await w.say("add tag product design");
    expect(addedDesign.join(" ")).toContain("Added tag: product design.");
    expect((await w.stored("career"))!.learned.skills).toEqual(["design"]);
    expect(await w.entityTags("career")).toContain("skill:design");

    expect(await w.texts("friendship", "outbound")).toEqual([]);
    expect(await w.texts("friendship", "inbound")).toEqual([]);

    await w.check();
    expect(await w.say("Find me a climbing partner.")).toEqual([expect.stringContaining("I'll check with a couple of people")]);
    expect(await w.texts("friendship", "inbound")).toEqual(["Find me a climbing partner."]);
    expect(await w.inReview()).toEqual([await w.idOf("friendship"), await w.idOf("friendship", sam)].sort());

    await w.say("add tag board games");
    await w.say("add tag pottery");
    expect((await w.stored("friendship"))!.learned.interests.sort()).toEqual(["board_games", "ceramics", "climbing"]);
  }, T);

  test("a request without the word find goes to the group too, and with matching off the group says that it waits", async () => {
    const w = await world({ matching: [] });
    await w.join("Jordan", "friends");
    await w.say("add tag climbing");
    expect((await w.say("I'm looking for a climbing partner"))[0]).toContain("I'll keep your request open");
    expect(await w.texts("friendship", "inbound")).toEqual(["I'm looking for a climbing partner"]);
    expect((await w.stored("friendship"))!.learned.desires.map(d => d[0])).toEqual(["climbing_partner"]);
  }, T);

  test("a group the person did not join or turned off gets nothing, and a group joined later starts only with explicit tags", async () => {
    const w = await world();
    await w.join("Jordan", "friends and work");
    await w.say("turn off friends");
    await w.say("I have a chronic health issue and love salsa dancing.");
    await w.say("add tag climbing");
    await w.say("add tag chess");
    expect((await w.stored("friendship"))!.learned.interests).toEqual([]);
    expect(await w.entityTags("friendship")).toEqual([]);
    expect(await w.idOf("love")).toBeUndefined();

    await w.say("turn on dating");
    expect(await w.entityTags("love")).toEqual(["interest:chess", "interest:climbing"]);
    expect((await w.stored("love"))!.learned.interests.sort()).toEqual(["chess", "climbing"]);
    expect(await w.everything("love")).not.toMatch(/chronic|health|salsa/);
  }, T);

  test("a removed tag leaves every group, and a private fact stays out of every group", async () => {
    const w = await world();
    await w.join("Jordan", "friends and dating");
    await w.say("add tag climbing");
    await w.say("add tag chess");
    await w.say("add tag board games");
    expect((await w.stored("friendship"))!.learned.interests.sort()).toEqual(["board_games", "chess", "climbing"]);
    expect((await w.stored("love"))!.learned.interests.sort()).toEqual(["board_games", "chess", "climbing"]);

    await w.say("remove tag climbing");
    for (const app of ["friendship", "love"] as const) {
      expect((await w.stored(app))!.learned.interests.sort(), app).toEqual(["board_games", "chess"]);
      expect(await w.entityTags(app), app).not.toContain("interest:climbing");
    }

    // Make a hub interest facet private -> dropped across groups and blocked from future syncs.
    const ntwrkId = (await w.idOf("ntwrk"))!;
    const facetAt = new Date(w.clock.now());
    await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from, observed_at)
      values ('ntwrk', ${`${ntwrkId}:said:chess`}, ${ntwrkId}, 'interest', 'chess', array['chess'], 'matchable', 'said', 'chat', 0.9, 'confirmed', ${facetAt}, ${facetAt})`;
    const page = (await w.say("show my facts"))[0]!;
    const number = /(\d+)\. \S+ · chess/.exec(page)![1]!;
    const prompt = (await w.say(`set fact scope ${number} to private`))[0]!;
    await w.say(/CONFIRM FACT EDIT \S+?(?=[,.\s])/.exec(prompt)![0]);
    for (const app of ["friendship", "love"] as const) {
      expect((await w.stored(app))!.learned.interests, app).toEqual(["board_games"]);
      expect(await w.entityTags(app), app).not.toContain("interest:chess");
    }
    await w.say("add tag chess");
    for (const app of ["friendship", "love"] as const) {
      expect(await w.everything(app), app).not.toContain("chess");
    }
  }, T);

  test("a member under 18 (English or Spanish/emoji), on a safety hold, or after STOP shares nothing to groups", async () => {
    const w = await world();
    await w.join("Jordan", "friends");
    await w.say("STOP");
    await w.say("add tag climbing");
    await w.say("Find me a climbing partner.");
    expect((await w.stored("friendship"))!.learned.interests).toEqual([]);
    expect(await w.entityTags("friendship")).toEqual([]);
    const [person] = await sql<{ person_id: string }[]>`select person_id from platform.phone_identities where e164 = ${w.phone}`;
    expect(await w.s.submitProfile(person!.person_id, "ntwrk", w.phone, "I love climbing.", { extras: { tags: ["climbing"] } }), "assistant after STOP").toBe("not_member");
    await w.say("START");
    expect(await w.s.submitProfile(person!.person_id, "ntwrk", w.phone, "I love climbing.", { extras: { tags: ["climbing"] } })).toBe("accepted");
    expect((await w.stored("friendship"))!.learned.interests, "START resumes The Network, and the group stays stopped").toEqual([]);

    const youngEn = "+17185553999";
    await w.join("Alex", "friends", youngEn);
    await w.say("Actually I'm 15", youngEn);
    await w.say("add tag climbing", youngEn);
    await w.say("Find me a climbing partner.", youngEn);
    expect((await w.stored("friendship", youngEn))?.learned.interests ?? []).toEqual([]);
    expect(await w.entityTags("friendship", youngEn)).toEqual([]);
    expect(await w.texts("friendship", "inbound", youngEn)).toEqual([]);

    const youngEs = "+17185553997";
    await w.join("Mateo", "friends", youngEs);
    await w.say("Tengo 15 😅", youngEs);
    await w.say("add tag climbing", youngEs);
    expect((await w.stored("friendship", youngEs))?.learned.interests ?? []).toEqual([]);
    expect(await w.entityTags("friendship", youngEs)).toEqual([]);

    const held = "+17185553998";
    await w.join("Robin", "friends", held);
    await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at) select person_id, 'ntwrk', gen_random_uuid(), now() from platform.phone_identities where e164 = ${held}`;
    await w.say("add tag climbing", held);
    expect((await w.stored("friendship", held))!.learned.interests).toEqual([]);
    expect(await w.entityTags("friendship", held)).toEqual([]);
  }, T);

  test("after the group answers a request, the conversation is back with The Network until the group writes again", async () => {
    const w = await world({ judged: true });
    const sam = await w.friend("Sam", true);
    await w.join("Jordan", "friends");
    await w.say("add tag climbing");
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
    await w.say("add tag climbing");
    const count = async () => Number((await sql`select count(*)::int as n from network.messages where direction = 'outbound' and app_id in ('friendship', 'love')`)[0]!.n);
    const before = await count();
    for (let day = 0; day < 4; day++) { w.clock.advance(DAY); await w.s.tick(); }
    expect(await count()).toBe(before);
  }, T);

  test("a report still goes to the app where they met, and is no request and no tag", async () => {
    const w = await world();
    await w.join("Jordan", "friends");
    expect((await w.say("Report Sam, he keeps sending me climbing pics"))[0]).toContain("couldn't match that name");
    expect((await w.stored("friendship"))!.learned.interests).toEqual([]);
  }, T);

  test("the missing identity check is named once, with the link, and only to the person who asked", async () => {
    const w = await world({ env: CHECK_ENV });
    const sam = await w.friend("Sam", true);
    await w.join("Jordan", "friends");
    await w.say("add tag climbing");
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
    await w.say("add tag climbing");
    expect((await w.say("Find me a climbing partner.")).join(" ")).toContain("I couldn't find someone");

    const v = await world({ env: CHECK_ENV });
    const failed = "+17185553001";
    await v.join("Kit", "friends", failed);
    await v.say("add tag climbing", failed);
    await v.check(failed, "fail");
    expect((await v.say("Find me a climbing partner.", failed)).join(" ")).not.toContain("check=id");
  }, T);

  test("one unchecked member does not end the request of a checked member, and is never named", async () => {
    const w = await world({ env: CHECK_ENV });
    const sam = await w.friend("Sam", true);
    await w.join("Jordan", "friends");
    await w.say("add tag climbing");
    const asker = await w.friend("Maya", true);
    const replies = await w.say("Find me a climbing partner.", asker);
    expect(replies.join(" ")).toContain("I'll check with a couple of people");
    expect(replies.join(" ")).not.toMatch(/Jordan|check=id/);
    expect(await w.inReview()).toEqual([await w.idOf("friendship", asker), await w.idOf("friendship", sam)].sort());
  }, T);
});
