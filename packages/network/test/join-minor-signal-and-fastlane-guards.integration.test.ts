import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { APPS, type AppId, type AppInfo, type DomainId } from "../../platform/src/apps.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { LOOKING_FOR_ASK_MINOR, NetworkService, WEBHOOK_PATH } from "../service/service.ts";

const T = 300_000;
const START = Date.UTC(2026, 11, 5, 16, 0, 0);
const SECRET = "whsec_join_minor_fastlane_guards_test";

describe.skipIf(!pgAvailable)("join minor-signal, safety-hold, and fast-lane YES guards (PG 16)", () => {
  let url: string;
  let sql: SQL;
  const openServices: NetworkService[] = [];
  let phoneSeq = 0;
  let evtSeq = 0;

  const newPhone = () => `+121255502${String(++phoneSeq).padStart(2, "0")}`;

  function createService(
    clock: SimClock,
    extra: { apps?: Record<AppId, AppInfo>; env?: Record<string, string | undefined> } = {},
  ) {
    const directs: Array<{ app: AppId; to: string; body: string }> = [];
    const s = new NetworkService({
      url,
      clock,
      instance: `join-guards-${openServices.length + 1}`,
      log: () => {},
      photoStorage: null,
      webhookSecret: SECRET,
      webhookSecrets: { love: SECRET, career: SECRET, friendship: SECRET, ntwrk: SECRET },
      env: { PLATFORM_ENV: "dev", ...(extra.env ?? {}) },
      ...(extra.apps ? { apps: extra.apps } : {}),
      networks: [
        { id: "ntwrk:nyc", matchingEnabled: false },
        { id: "friendship:nyc", matchingEnabled: false },
        { id: "love:nyc", matchingEnabled: false },
        { id: "career:nyc", matchingEnabled: false },
      ],
      adapter: (_net, rt) => {
        const a = new DryRunAdapter(() => {});
        a.direct = async (to, body) => {
          directs.push({ app: rt.app.id, to, body });
          return "dry_run";
        };
        return a;
      },
    });
    openServices.push(s);
    return { s, directs };
  }

  async function sendSms(
    s: NetworkService,
    clock: SimClock,
    from: string,
    body: string,
    app?: AppId,
  ): Promise<string> {
    const n = ++evtSeq;
    const raw = JSON.stringify({
      id: `evt_guard_${n}`,
      type: "message.received",
      api_version: "2026-10-01",
      created_at: clock.now(),
      organization_id: "org_test",
      data: {
        message_id: `msg_guard_${n}`,
        sender: from,
        chat_id: from,
        text: body,
        protocol: "imessage",
      },
    });
    const path = app ? `${WEBHOOK_PATH}/${app}` : WEBHOOK_PATH;
    const res = await s.fetch(new Request(`http://127.0.0.1${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-blooio-signature": signBlooioPayload(SECRET, raw, Math.floor(clock.now() / 1000)),
      },
      body: raw,
    }));
    expect(res.status).toBe(200);
    clock.advance(MINUTE);
    return ((await res.json()) as { result: string }).result;
  }

  async function enabledDomainsInDb(personId: string): Promise<DomainId[]> {
    const rows = await sql<{ domain: DomainId }[]>`
      select domain from platform.member_domains
      where person_id = ${personId}::uuid and enabled = true
      order by domain`;
    return rows.map(r => r.domain);
  }

  async function memberRowCount(appId: AppId, personId: string): Promise<number> {
    const [row] = await sql.begin(async tx => {
      await tx`select set_config('app.app_id', ${appId}, true)`;
      return tx<{ n: number }[]>`
        select count(*)::int as n from network.members
        where app_id = ${appId} and person_id = ${personId}::uuid`;
    });
    return row?.n ?? 0;
  }

  beforeAll(async () => {
    url = await migratedDb("join_minor_fastlane_guards");
    sql = new SQL({ url, max: 4 });
  }, T);

  afterEach(async () => {
    for (const s of openServices.splice(0)) {
      await s.close().catch(() => {});
    }
  });

  afterAll(async () => {
    for (const s of openServices.splice(0)) {
      await s.close().catch(() => {});
    }
    await sql?.close();
    if (url) await dropDb(url);
  });

  test("1. Web Accounts.join refuses love/career and caps ntwrk domains when person_minor_signals or age conflict is open", async () => {
    const clock = new SimClock(START);
    const { s } = createService(clock);
    await s.start();

    const phone = newPhone();
    const initial = await s.accounts.join(s.apps.friendship, { e164: phone, personId: null }, {
      firstName: "Jordan",
      age: 26,
      homeCity: "nyc",
      consent: { sms: true, wording: s.apps.friendship.consent.text },
    });
    expect(initial.ok).toBe(true);
    const person = (await s.accounts.personFor(phone))!;

    await sql`
      insert into platform.person_minor_signals (person_id, at)
      values (${person.id}::uuid, ${new Date(clock.now())})`;

    const loveAttempt = await s.accounts.join(s.apps.love, { e164: phone, personId: person.id }, {
      firstName: "Jordan",
      age: 26,
      homeCity: "nyc",
      consent: { sms: true, wording: s.apps.love.consent.text },
    });
    expect(loveAttempt).toEqual({ ok: false, error: "under_age" });
    expect(await s.people.getMembership(person.id, "love")).toBeUndefined();

    const careerAttempt = await s.accounts.join(s.apps.career, { e164: phone, personId: person.id }, {
      firstName: "Jordan",
      age: 26,
      homeCity: "nyc",
      consent: { sms: true, wording: s.apps.career.consent.text },
    });
    expect(careerAttempt).toEqual({ ok: false, error: "under_age" });
    expect(await s.people.getMembership(person.id, "career")).toBeUndefined();

    // Even using 13+ APPS.love directly, an open minor signal still refuses adult-only love/career.
    const rawLoveAttempt = await s.accounts.join(APPS.love, { e164: phone, personId: person.id }, {
      firstName: "Jordan",
      age: 26,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.love.consent.text },
    });
    expect(rawLoveAttempt).toEqual({ ok: false, error: "under_age" });
    expect(await s.people.getMembership(person.id, "love")).toBeUndefined();

    // Joining ntwrk with love/career/friendship domains must cap domain age to minor (friendship only).
    const ntwrkJoin = await s.accounts.join(s.apps.ntwrk, { e164: phone, personId: person.id }, {
      firstName: "Jordan",
      age: 26,
      homeCity: "nyc",
      domains: ["love", "career", "friendship"],
      consent: { sms: true, wording: s.apps.ntwrk.consent.text },
    });
    expect(ntwrkJoin.ok).toBe(true);
    expect(await enabledDomainsInDb(person.id)).toEqual(["friendship"]);
    expect(await s.people.getMembership(person.id, "love")).toBeUndefined();
    expect(await s.people.getMembership(person.id, "career")).toBeUndefined();
    expect(await memberRowCount("love", person.id)).toBe(0);
    expect(await memberRowCount("career", person.id)).toBe(0);

    // Age conflict on an adult-only app also refuses love/career and caps ntwrk domains.
    const conflictPhone = newPhone();
    expect((await s.accounts.join(s.apps.friendship, { e164: conflictPhone, personId: null }, {
      firstName: "Devon",
      age: 30,
      homeCity: "nyc",
      consent: { sms: true, wording: s.apps.friendship.consent.text },
    })).ok).toBe(true);
    const conflictPerson = (await s.accounts.personFor(conflictPhone))!;
    await s.accounts.recordAge(conflictPhone, conflictPerson, 24);
    expect((await s.accounts.knownAges(conflictPhone, conflictPerson)).conflict).toBe(true);

    expect(await s.accounts.join(s.apps.love, { e164: conflictPhone, personId: conflictPerson.id }, {
      firstName: "Devon",
      age: 24,
      homeCity: "nyc",
      consent: { sms: true, wording: s.apps.love.consent.text },
    })).toEqual({ ok: false, error: "under_age" });

    expect((await s.accounts.join(s.apps.ntwrk, { e164: conflictPhone, personId: conflictPerson.id }, {
      firstName: "Devon",
      age: 24,
      homeCity: "nyc",
      domains: ["love", "career", "friendship"],
      consent: { sms: true, wording: s.apps.ntwrk.consent.text },
    })).ok).toBe(true);
    expect(await enabledDomainsInDb(conflictPerson.id)).toEqual(["friendship"]);
    expect(await s.people.getMembership(conflictPerson.id, "love")).toBeUndefined();
    expect(await s.people.getMembership(conflictPerson.id, "career")).toBeUndefined();
  }, T);

  test("2. Web Accounts.join with active safety quarantine or staff safety hold does not enable or provision extra domains", async () => {
    const clock = new SimClock(START);
    const { s } = createService(clock);
    await s.start();

    // (a) Active person_safety_quarantine
    const quarantinedPhone = newPhone();
    expect((await s.accounts.join(s.apps.friendship, { e164: quarantinedPhone, personId: null }, {
      firstName: "Morgan",
      age: 28,
      homeCity: "nyc",
      consent: { sms: true, wording: s.apps.friendship.consent.text },
    })).ok).toBe(true);
    const quarantinedPerson = (await s.accounts.personFor(quarantinedPhone))!;
    await s.accounts.recordSafetyQuarantine(quarantinedPerson.id, "safety_review", "friendship", "case-q-1", clock.now());
    expect(await s.accounts.hasActiveSafetyHoldOrQuarantine(quarantinedPerson.id)).toBe(true);

    const ntwrkQuarantined = await s.accounts.join(s.apps.ntwrk, { e164: quarantinedPhone, personId: quarantinedPerson.id }, {
      firstName: "Morgan",
      age: 28,
      homeCity: "nyc",
      domains: ["love", "career"],
      consent: { sms: true, wording: s.apps.ntwrk.consent.text },
    });
    expect(ntwrkQuarantined.ok).toBe(true);
    expect(await s.people.getMembership(quarantinedPerson.id, "love")).toBeUndefined();
    expect(await s.people.getMembership(quarantinedPerson.id, "career")).toBeUndefined();
    expect(await memberRowCount("love", quarantinedPerson.id)).toBe(0);
    expect(await memberRowCount("career", quarantinedPerson.id)).toBe(0);
    const quarantinedDomains = await enabledDomainsInDb(quarantinedPerson.id);
    expect(quarantinedDomains).not.toContain("love");
    expect(quarantinedDomains).not.toContain("career");

    // (b) Active platform.staff_safety_holds
    const heldPhone = newPhone();
    expect((await s.accounts.join(s.apps.friendship, { e164: heldPhone, personId: null }, {
      firstName: "Avery",
      age: 29,
      homeCity: "nyc",
      consent: { sms: true, wording: s.apps.friendship.consent.text },
    })).ok).toBe(true);
    const heldPerson = (await s.accounts.personFor(heldPhone))!;
    await sql`
      insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
      values (${heldPerson.id}::uuid, 'friendship', ${randomUUID()}::uuid, ${new Date(clock.now())})`;
    expect(await s.accounts.hasActiveSafetyHoldOrQuarantine(heldPerson.id)).toBe(true);

    const ntwrkHeld = await s.accounts.join(s.apps.ntwrk, { e164: heldPhone, personId: heldPerson.id }, {
      firstName: "Avery",
      age: 29,
      homeCity: "nyc",
      domains: ["love", "career"],
      consent: { sms: true, wording: s.apps.ntwrk.consent.text },
    });
    expect(ntwrkHeld.ok).toBe(true);
    expect(await s.people.getMembership(heldPerson.id, "love")).toBeUndefined();
    expect(await s.people.getMembership(heldPerson.id, "career")).toBeUndefined();
    const heldDomains = await enabledDomainsInDb(heldPerson.id);
    expect(heldDomains).not.toContain("love");
    expect(heldDomains).not.toContain("career");
  }, T);

  test("3. SMS fast-lane YES blocks minor signals, safety quarantine, verify:age:fail, and restricted/under-review memberships; waitlist fast-lane creates onboarding state", async () => {
    const clock = new SimClock(START);
    const { s, directs } = createService(clock);
    await s.start();

    // (a) Active friendship + open person_minor_signals -> NOT fast-lane admitted into love
    const minorPhone = newPhone();
    expect((await s.accounts.join(s.apps.friendship, { e164: minorPhone, personId: null }, {
      firstName: "Alex",
      age: 28,
      homeCity: "nyc",
      consent: { sms: true, wording: s.apps.friendship.consent.text },
    })).ok).toBe(true);
    const minorPerson = (await s.accounts.personFor(minorPhone))!;
    await sql`
      insert into platform.person_minor_signals (person_id, at)
      values (${minorPerson.id}::uuid, ${new Date(clock.now())})`;

    directs.length = 0;
    expect(await sendSms(s, clock, minorPhone, "slop.date")).toBe("under_age");
    expect(directs.some(d => d.to === minorPhone && d.body.includes("Reply YES"))).toBe(false);
    expect(await s.people.getMembership(minorPerson.id, "love")).toBeUndefined();

    // (b) Active friendship + active safety quarantine -> NOT offered or admitted via fast-lane YES
    const quarantinePhone = newPhone();
    expect((await s.accounts.join(s.apps.friendship, { e164: quarantinePhone, personId: null }, {
      firstName: "Casey",
      age: 28,
      homeCity: "nyc",
      consent: { sms: true, wording: s.apps.friendship.consent.text },
    })).ok).toBe(true);
    const quarantinePerson = (await s.accounts.personFor(quarantinePhone))!;
    await s.accounts.recordSafetyQuarantine(quarantinePerson.id, "safety_review", "friendship", "case-fl-1", clock.now());

    directs.length = 0;
    expect(await sendSms(s, clock, quarantinePhone, "slop.date")).toBe("join_asked");
    expect(directs.some(d => d.to === quarantinePhone && d.body.includes("Reply YES"))).toBe(false);
    await sendSms(s, clock, quarantinePhone, "YES");
    expect(await s.people.getMembership(quarantinePerson.id, "love")).toBeUndefined();

    // (c) Restricted friendship membership -> NOT offered or admitted via fast-lane YES
    const restrictedPhone = newPhone();
    expect((await s.accounts.join(s.apps.friendship, { e164: restrictedPhone, personId: null }, {
      firstName: "Taylor",
      age: 28,
      homeCity: "nyc",
      consent: { sms: true, wording: s.apps.friendship.consent.text },
    })).ok).toBe(true);
    const restrictedPerson = (await s.accounts.personFor(restrictedPhone))!;
    await sql`
      update platform.memberships set state = 'restricted'
      where person_id = ${restrictedPerson.id}::uuid and app_id = 'friendship'`;

    directs.length = 0;
    expect(await sendSms(s, clock, restrictedPhone, "slop.date")).toBe("join_asked");
    expect(directs.some(d => d.to === restrictedPhone && d.body.includes("Reply YES"))).toBe(false);
    await sendSms(s, clock, restrictedPhone, "YES");
    expect(await s.people.getMembership(restrictedPerson.id, "love")).toBeUndefined();

    // (d) Under-review friendship membership (review IS NOT NULL) -> NOT offered or admitted via fast-lane YES
    const reviewPhone = newPhone();
    expect((await s.accounts.join(s.apps.friendship, { e164: reviewPhone, personId: null }, {
      firstName: "Drew",
      age: 28,
      homeCity: "nyc",
      consent: { sms: true, wording: s.apps.friendship.consent.text },
    })).ok).toBe(true);
    const reviewPerson = (await s.accounts.personFor(reviewPhone))!;
    await sql`
      update platform.memberships set review = 'recycled_number'
      where person_id = ${reviewPerson.id}::uuid and app_id = 'friendship'`;

    directs.length = 0;
    expect(await sendSms(s, clock, reviewPhone, "slop.date")).toBe("join_asked");
    expect(directs.some(d => d.to === reviewPhone && d.body.includes("Reply YES"))).toBe(false);
    await sendSms(s, clock, reviewPhone, "YES");
    expect(await s.people.getMembership(reviewPerson.id, "love")).toBeUndefined();

    // (e) Confirmed verify:age:fail facet blocks fast-lane YES into love
    const failedVerifyPhone = newPhone();
    expect((await s.accounts.join(s.apps.friendship, { e164: failedVerifyPhone, personId: null }, {
      firstName: "Quinn",
      age: 28,
      homeCity: "nyc",
      consent: { sms: true, wording: s.apps.friendship.consent.text },
    })).ok).toBe(true);
    const failedVerifyPerson = (await s.accounts.personFor(failedVerifyPhone))!;
    const failedMembership = (await s.people.getMembership(failedVerifyPerson.id, "friendship"))!;
    await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'friendship', true)`;
      await tx`
        insert into network.facets
          (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from, revision)
        values
          ('friendship', ${`${failedMembership.memberId}:verify:age`}, ${failedMembership.memberId}, 'fact',
           'Age check failed', ${tx.array(["verify:age:fail"], "TEXT")}, 'agent_private', 'vouched', 'staff',
           1.0, 'confirmed', ${new Date(clock.now())}, 1)
        on conflict (id) do nothing`;
    });

    directs.length = 0;
    expect(await sendSms(s, clock, failedVerifyPhone, "slop.date")).toBe("under_age");
    expect(directs.some(d => d.to === failedVerifyPhone && d.body.includes("Reply YES"))).toBe(false);
    expect(await s.people.getMembership(failedVerifyPerson.id, "love")).toBeUndefined();

    await s.close();

    // (f) Eligible adult joining a waitlist app via fast-lane YES gets state: "onboarding" (not "active")
    const waitlistApps: Record<AppId, AppInfo> = {
      ...APPS,
      career: { ...APPS.career, joinMode: "waitlist" },
    };
    const { s: waitlistSvc, directs: waitlistDirects } = createService(clock, { apps: waitlistApps });
    await waitlistSvc.start();

    const adultPhone = newPhone();
    expect((await waitlistSvc.accounts.join(waitlistSvc.apps.friendship, { e164: adultPhone, personId: null }, {
      firstName: "Riley",
      age: 29,
      homeCity: "nyc",
      consent: { sms: true, wording: waitlistSvc.apps.friendship.consent.text },
    })).ok).toBe(true);
    const adultPerson = (await waitlistSvc.accounts.personFor(adultPhone))!;

    expect(await sendSms(waitlistSvc, clock, adultPhone, "peon.biz")).toBe("join_asked");
    expect(waitlistDirects.at(-1)?.body).toContain("You already have a Network account as Riley. Reply YES to turn on peon");

    expect(await sendSms(waitlistSvc, clock, adultPhone, "YES")).toBe("joined");
    const careerMembership = await waitlistSvc.people.getMembership(adultPerson.id, "career");
    expect(careerMembership).toBeDefined();
    expect(careerMembership?.state).toBe("onboarding");
    expect(await memberRowCount("career", adultPerson.id)).toBe(0);
  }, T);

  test("4. Regular SMS join() refuses love for a person with open person_minor_signals even when lowest_age = 25, and caps ntwrk domains", async () => {
    const clock = new SimClock(START);
    const { s } = createService(clock);
    await s.start();

    // Person with lowest_age = 25, no active memberships (regular SMS join path, not fast-lane)
    const phone = newPhone();
    const person = await s.accounts.createPerson(phone, "otp_sms", 25);
    expect(person.lowestAge).toBe(25);
    await sql`
      insert into platform.person_minor_signals (person_id, at)
      values (${person.id}::uuid, ${new Date(clock.now())})`;

    // Shared-line keyword attempt on love is refused cleanly
    expect(await sendSms(s, clock, phone, "slop.date")).toBe("under_age");
    expect(await s.people.getMembership(person.id, "love")).toBeUndefined();
    expect(await memberRowCount("love", person.id)).toBe(0);

    // Dedicated love-line direct join answer ("Sam, 25, New York") is also refused cleanly
    expect(await sendSms(s, clock, phone, "Sam, 25, New York", "love")).toBe("under_age");
    expect(await s.people.getMembership(person.id, "love")).toBeUndefined();
    expect(await memberRowCount("love", person.id)).toBe(0);

    // Regular SMS join on ntwrk succeeds without enabling love/career domains and asks minor looking-for prompt
    const ntwrkPhone = newPhone();
    const ntwrkPerson = await s.accounts.createPerson(ntwrkPhone, "otp_sms", 25);
    await sql`
      insert into platform.person_minor_signals (person_id, at)
      values (${ntwrkPerson.id}::uuid, ${new Date(clock.now())})`;

    expect(await sendSms(s, clock, ntwrkPhone, "hello")).toBe("join_asked");
    expect(await sendSms(s, clock, ntwrkPhone, "Jamie, 25, New York")).toBe("joined");
    const ntwrkMembership = await s.people.getMembership(ntwrkPerson.id, "ntwrk");
    expect(ntwrkMembership?.state).toBe("active");
    const ntwrkDomains = await enabledDomainsInDb(ntwrkPerson.id);
    expect(ntwrkDomains).not.toContain("love");
    expect(ntwrkDomains).not.toContain("career");
    const outboundBodies = (await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'ntwrk', true)`;
      return tx<{ body: string }[]>`
        select body from network.messages
        where app_id = 'ntwrk' and member_id = ${ntwrkMembership!.memberId} and direction = 'outbound'
        order by ts, id`;
    })).map(r => r.body);
    expect(outboundBodies.some(b => b.includes(LOOKING_FOR_ASK_MINOR))).toBe(true);
  }, T);

  test("5. Web Accounts.join refuses love/career and caps ntwrk domains on confirmed verify:age:fail or age_check_carryovers without minor signal or age conflict", async () => {
    const clock = new SimClock(START);
    const { s } = createService(clock);
    await s.start();

    // (a) Person with consistent adult age 27, no minor signal, no age conflict, but confirmed verify:age:fail facet
    const failFacetPhone = newPhone();
    expect((await s.accounts.join(s.apps.friendship, { e164: failFacetPhone, personId: null }, {
      firstName: "Morgan",
      age: 27,
      homeCity: "nyc",
      consent: { sms: true, wording: s.apps.friendship.consent.text },
    })).ok).toBe(true);
    const failFacetPerson = (await s.accounts.personFor(failFacetPhone))!;
    const failFacetMembership = (await s.people.getMembership(failFacetPerson.id, "friendship"))!;
    expect(await s.people.minorSignalOpen(failFacetPerson.id)).toBe(false);
    expect((await s.accounts.knownAges(failFacetPhone, failFacetPerson)).conflict).toBe(false);
    expect(await s.accounts.hasFailedAgeCheck(failFacetPerson.id)).toBe(false);

    // A confirmed verify:age:fail facet refuses love/career and caps ntwrk domains.
    await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'friendship', true)`;
      await tx`
        insert into network.facets
          (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from, revision)
        values
          ('friendship', ${`${failFacetMembership.memberId}:verify:age:active`}, ${failFacetMembership.memberId}, 'fact',
           'Age check failed', ${tx.array(["verify:age:fail"], "TEXT")}, 'agent_private', 'vouched', 'staff',
           1.0, 'confirmed', ${new Date(clock.now())}, 1)`;
    });
    expect(await s.accounts.hasFailedAgeCheck(failFacetPerson.id)).toBe(true);

    expect(await s.accounts.join(s.apps.love, { e164: failFacetPhone, personId: failFacetPerson.id }, {
      firstName: "Morgan",
      age: 27,
      homeCity: "nyc",
      consent: { sms: true, wording: s.apps.love.consent.text },
    })).toEqual({ ok: false, error: "under_age" });
    expect(await s.people.getMembership(failFacetPerson.id, "love")).toBeUndefined();
    expect(await memberRowCount("love", failFacetPerson.id)).toBe(0);

    expect(await s.accounts.join(s.apps.career, { e164: failFacetPhone, personId: failFacetPerson.id }, {
      firstName: "Morgan",
      age: 27,
      homeCity: "nyc",
      consent: { sms: true, wording: s.apps.career.consent.text },
    })).toEqual({ ok: false, error: "under_age" });
    expect(await s.people.getMembership(failFacetPerson.id, "career")).toBeUndefined();
    expect(await memberRowCount("career", failFacetPerson.id)).toBe(0);

    const ntwrkJoin = await s.accounts.join(s.apps.ntwrk, { e164: failFacetPhone, personId: failFacetPerson.id }, {
      firstName: "Morgan",
      age: 27,
      homeCity: "nyc",
      domains: ["love", "career", "friendship"],
      consent: { sms: true, wording: s.apps.ntwrk.consent.text },
    });
    expect(ntwrkJoin.ok).toBe(true);
    expect(await enabledDomainsInDb(failFacetPerson.id)).toEqual(["friendship"]);
    expect(await s.people.getMembership(failFacetPerson.id, "love")).toBeUndefined();
    expect(await s.people.getMembership(failFacetPerson.id, "career")).toBeUndefined();
    expect(await memberRowCount("love", failFacetPerson.id)).toBe(0);
    expect(await memberRowCount("career", failFacetPerson.id)).toBe(0);

    // (b) Person with consistent adult age 27, no minor signal, no age conflict, and an age_check_carryovers record
    const carryoverPhone = newPhone();
    expect((await s.accounts.join(s.apps.friendship, { e164: carryoverPhone, personId: null }, {
      firstName: "Avery",
      age: 27,
      homeCity: "nyc",
      consent: { sms: true, wording: s.apps.friendship.consent.text },
    })).ok).toBe(true);
    const carryoverPerson = (await s.accounts.personFor(carryoverPhone))!;
    await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'friendship', true)`;
      await tx`
        insert into platform.age_check_carryovers (person_id, app_id)
        values (${carryoverPerson.id}::uuid, 'friendship')`;
    });

    expect(await s.accounts.join(s.apps.love, { e164: carryoverPhone, personId: carryoverPerson.id }, {
      firstName: "Avery",
      age: 27,
      homeCity: "nyc",
      consent: { sms: true, wording: s.apps.love.consent.text },
    })).toEqual({ ok: false, error: "under_age" });
    expect(await s.people.getMembership(carryoverPerson.id, "love")).toBeUndefined();
    expect(await memberRowCount("love", carryoverPerson.id)).toBe(0);

    expect(await s.accounts.join(s.apps.career, { e164: carryoverPhone, personId: carryoverPerson.id }, {
      firstName: "Avery",
      age: 27,
      homeCity: "nyc",
      consent: { sms: true, wording: s.apps.career.consent.text },
    })).toEqual({ ok: false, error: "under_age" });
    expect(await s.people.getMembership(carryoverPerson.id, "career")).toBeUndefined();
    expect(await memberRowCount("career", carryoverPerson.id)).toBe(0);

    const carryoverNtwrk = await s.accounts.join(s.apps.ntwrk, { e164: carryoverPhone, personId: carryoverPerson.id }, {
      firstName: "Avery",
      age: 27,
      homeCity: "nyc",
      domains: ["love", "career", "friendship"],
      consent: { sms: true, wording: s.apps.ntwrk.consent.text },
    });
    expect(carryoverNtwrk.ok).toBe(true);
    expect(await enabledDomainsInDb(carryoverPerson.id)).toEqual(["friendship"]);
    expect(await s.people.getMembership(carryoverPerson.id, "love")).toBeUndefined();
    expect(await s.people.getMembership(carryoverPerson.id, "career")).toBeUndefined();
  }, T);
});
