import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { DAY, HOUR, SimClock, type MemberId } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropTestDb, pgAvailable, testDb } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

const START = Date.UTC(2026, 11, 22, 16, 0, 0);
const SECRET = "calendar-ics-safety-secret-0123456789abcdef";

let phoneSeq = 6100;
const nextPhone = () => `+1212555${String(++phoneSeq).padStart(4, "0")}`;

async function enrollMember(
  service: NetworkService,
  app: "love" | "friendship" | "ntwrk",
  name: string,
  age: number,
  e164: string,
) {
  const appInfo = service.apps[app];
  const inv = await service.accounts.invite(appInfo, e164);
  if (!inv) throw new Error(`failed to invite ${app}:${e164}`);
  const res = await service.accounts.join(appInfo, { e164, personId: inv.personId }, {
    firstName: name,
    age,
    homeCity: "nyc",
    consent: { sms: true, wording: appInfo.consent.text },
  });
  if (!res.ok) throw new Error(`failed to join ${app}:${e164}: ${JSON.stringify(res)}`);
  const rt = service.runtimeFor(app, "nyc");
  if (!rt) throw new Error(`missing runtime ${app}:nyc`);
  await rt.unitOfWork(net => net.tick(service.clock.now()));
  return { personId: res.membership.personId, memberId: res.membership.memberId as MemberId, e164 };
}

async function seedScheduledMeetup(
  service: NetworkService,
  app: "love" | "friendship" | "ntwrk",
  oppId: string,
  a: MemberId,
  b: MemberId,
  opts: { category?: string; teenRuleAt?: number; venue?: string } = {},
) {
  const rt = await service.runtimeOfMember(app, a);
  if (!rt) throw new Error(`missing runtime for ${app}:${a}`);
  const meetingAt = service.clock.now() + 2 * DAY;
  await rt.unitOfWork(net => {
    const st = net.exportState();
    st.opps.push({
      id: oppId,
      origin: "engine",
      kind: "intro",
      category: opts.category ?? (app === "love" ? "love" : "friendship"),
      objective: "coffee meetup",
      detail: "coffee meetup",
      participants: [a, b],
      alternates: [],
      primed: [a, b],
      status: [[a, "yes"], [b, "yes"]],
      explanations: { [a]: "Good match.", [b]: "Good match." },
      stage: "scheduled",
      deadline: meetingAt,
      createdAt: service.clock.now(),
      meetingAt,
      ...(opts.teenRuleAt !== undefined ? { teenRuleAt: opts.teenRuleAt } : {}),
      venueId: "devocion",
      venue: opts.venue ?? "Devocion",
      venueArea: "Williamsburg",
      scheduleRevision: 0,
      score: 0.9,
      components: {
        fit: 0.9, mutualBenefit: 0.9, warmPath: 0, novelty: 0.8, timingFit: 0.9,
        activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0.9,
      },
      generator: "shared_interest",
      exploration: false,
      tags: ["coffee"],
      replacements: 0,
      sameDay: false,
      contacted: [a, b],
      reminded: [],
      feedbackFrom: [],
    } as unknown as (typeof st.opps)[number]);
    net.importState(st);
  });
  const url = service.calendarLinkFor(app, {
    id: oppId,
    stage: "scheduled",
    meetingAt,
    venue: opts.venue ?? "Devocion",
    scheduleRevision: 0,
  }, a);
  if (!url) throw new Error("expected calendarLinkFor URL");
  return { rt, url, meetingAt };
}

describe.skipIf(!pgAvailable && process.env.REQUIRE_PG !== "1")("GET /cal/:token.ics safety, age, and cross-app host isolation", () => {
  let dbUrl = "";
  let sql: SQL;
  const open: NetworkService[] = [];

  beforeAll(async () => {
    dbUrl = await testDb();
    sql = new SQL({ url: dbUrl, max: 2 });
  }, 60_000);

  afterEach(async () => {
    for (const s of open.splice(0)) await s.close().catch(() => {});
  });

  afterAll(async () => {
    await sql?.close().catch(() => {});
    if (dbUrl) await dropTestDb();
  });

  function makeService(clock: SimClock, allowMinors = false) {
    const s = new NetworkService({
      url: dbUrl,
      clock,
      instance: `cal-ics-${Math.random().toString(36).slice(2, 7)}`,
      log: () => {},
      env: { PLATFORM_ENV: "dev", NETWORK_ALLOW_MINORS: allowMinors ? "1" : "0" },
      networks: [
        { id: "love:nyc", matchingEnabled: true },
        { id: "friendship:nyc", matchingEnabled: true },
        { id: "ntwrk:nyc", matchingEnabled: false },
      ],
      devMatching: ["love:nyc", "friendship:nyc"],
      calendarLinks: true,
      webhookSecret: SECRET,
      adapter: () => new DryRunAdapter(() => {}),
    });
    open.push(s);
    return s;
  }

  test("enforces cross-app Host isolation and blocks quarantined, staff-held, trust-held, phone-held, review-held, and banned accounts", async () => {
    const clock = new SimClock(START);
    const service = makeService(clock);
    await service.start();

    const alice = await enrollMember(service, "love", "Alice", 29, nextPhone());
    const bob = await enrollMember(service, "love", "Bob", 30, nextPhone());
    const { rt, url } = await seedScheduledMeetup(service, "love", "opp-love-safety", alice.memberId, bob.memberId);

    // Baseline on matching brand host succeeds.
    expect((await service.publicFetch(new Request(url))).status).toBe(200);

    // 1. Cross-app Host leak and unknown external Host must return 404.
    const path = new URL(url).pathname;
    expect((await service.publicFetch(new Request(`https://friends.help${path}`))).status).toBe(404);
    expect((await service.publicFetch(new Request(`https://peon.biz${path}`))).status).toBe(404);
    expect((await service.publicFetch(new Request(`https://evil.example${path}`))).status).toBe(404);

    // 2. Active safety quarantine -> 404.
    await sql`insert into platform.person_safety_quarantine (person_id, active, reason, origin_app, created_at)
      values (${alice.personId}, true, 'safety_test', 'love', ${clock.now()})
      on conflict (person_id) do update set active = true, cleared_at = null`;
    expect((await service.publicFetch(new Request(url))).status).toBe(404);
    await sql`update platform.person_safety_quarantine set active = false, cleared_at = ${clock.now()} where person_id = ${alice.personId}`;
    expect((await service.publicFetch(new Request(url))).status).toBe(200);

    // 3. App-scoped staff safety hold -> 404.
    await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
      values (${alice.personId}::uuid, 'love', gen_random_uuid(), ${new Date(clock.now())})`;
    expect((await service.publicFetch(new Request(url))).status).toBe(404);
    await sql`delete from platform.staff_safety_holds where person_id = ${alice.personId}::uuid`;
    expect((await service.publicFetch(new Request(url))).status).toBe(200);

    // 4. Runtime trust hold (even while the opportunity remains scheduled in state) -> 404.
    await rt.unitOfWork(net => {
      const st = net.exportState();
      st.trust = [...st.trust.filter(t => t.id !== alice.memberId), {
        id: alice.memberId,
        score: 6,
        level: "hold",
        events: [],
        reportsFrom: [],
        blocksMade: [],
        heldAt: clock.now(),
      }];
      net.importState(st);
    });
    expect((await service.publicFetch(new Request(url))).status).toBe(404);
    await rt.unitOfWork(net => {
      net.trust.lift(alice.memberId, clock.now());
    });
    expect((await service.publicFetch(new Request(url))).status).toBe(200);

    // 5. Membership review hold -> 404.
    await sql`update platform.memberships set review = 'recycled_number'
      where app_id = 'love' and person_id = ${alice.personId}::uuid`;
    expect((await service.publicFetch(new Request(url))).status).toBe(404);
    await sql`update platform.memberships set review = null where app_id = 'love' and person_id = ${alice.personId}::uuid`;
    expect((await service.publicFetch(new Request(url))).status).toBe(200);

    // 6. Phone identity hold -> 404.
    await sql`update platform.phone_identities set hold = 'recycled_number', hold_at = ${new Date(clock.now())} where person_id = ${alice.personId}::uuid`;
    expect((await service.publicFetch(new Request(url))).status).toBe(404);
    await sql`update platform.phone_identities set hold = null, hold_at = null where person_id = ${alice.personId}::uuid`;
    expect((await service.publicFetch(new Request(url))).status).toBe(200);

    // 7. Person ban -> 404.
    await service.accounts.store.ban({
      id: "ban-cal-ics",
      scope: "person",
      personId: alice.personId,
      phoneHash: service.accounts.phoneHash(alice.e164),
      reason: "safety_test",
      reportId: null,
      bannedBy: "staff:test",
      at: clock.now(),
    });
    expect((await service.publicFetch(new Request(url))).status).toBe(404);
  }, 60_000);

  test("blocks minor-signal, confirmed verify:age:fail, and adult-to-minor downgrades while allowing legitimate teen friendship meetups", async () => {
    const clock = new SimClock(START);
    const service = makeService(clock, true);
    await service.start();

    const carol = await enrollMember(service, "love", "Carol", 27, nextPhone());
    const dave = await enrollMember(service, "love", "Dave", 28, nextPhone());
    const { rt: loveRt, url: loveUrl } = await seedScheduledMeetup(service, "love", "opp-love-age", carol.memberId, dave.memberId);
    expect((await service.publicFetch(new Request(loveUrl))).status).toBe(200);

    // 1. Open minor signal -> 404.
    await sql`insert into platform.person_minor_signals (person_id, at)
      values (${carol.personId}::uuid, ${new Date(clock.now())})
      on conflict (person_id) do nothing`;
    expect((await service.publicFetch(new Request(loveUrl))).status).toBe(404);
    await sql`delete from platform.person_minor_signals where person_id = ${carol.personId}::uuid`;
    expect((await service.publicFetch(new Request(loveUrl))).status).toBe(200);

    // 2. Confirmed staff verify:age:fail facet on love -> 404.
    await loveRt.scoped(tx => tx`insert into network.facets
      (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, status, confidence, valid_from, observed_at)
      values ('love', ${`${carol.memberId}:age-fail-test`}, ${carol.memberId}, 'verification', 'age_check_failed',
        array['verify:age:fail'], 'agent_private', 'vouched', 'staff', 'confirmed', 1, ${new Date(clock.now())}, ${new Date(clock.now())})`);
    expect((await service.publicFetch(new Request(loveUrl))).status).toBe(404);
    await loveRt.scoped(tx => tx`delete from network.facets where app_id = 'love' and id = ${`${carol.memberId}:age-fail-test`}`);
    expect((await service.publicFetch(new Request(loveUrl))).status).toBe(200);

    // 3. Adult-to-minor downgrade via Accounts.recordAge -> 404 on adult love booking.
    const carolPerson = await service.accounts.personFor(carol.e164);
    await service.accounts.recordAge(carol.e164, carolPerson, 16);
    expect((await service.publicFetch(new Request(loveUrl))).status).toBe(404);

    // 4. Legitimate 16yo teen friendship booking with teenRuleAt on friends.help still returns 200 (and 404 on non-teen booking).
    const teenA = await enrollMember(service, "friendship", "Mia", 16, nextPhone());
    const teenB = await enrollMember(service, "friendship", "Leo", 16, nextPhone());
    const { url: teenUrl } = await seedScheduledMeetup(service, "friendship", "opp-teen-ok", teenA.memberId, teenB.memberId, {
      category: "friendship",
      teenRuleAt: clock.now(),
    });
    expect((await service.publicFetch(new Request(teenUrl))).status).toBe(200);

    const { url: nonTeenUrl } = await seedScheduledMeetup(service, "friendship", "opp-teen-unruled", teenA.memberId, teenB.memberId, {
      category: "friendship",
    });
    expect((await service.publicFetch(new Request(nonTeenUrl))).status).toBe(404);
    expect(HOUR).toBeGreaterThan(0);
  }, 60_000);
});
