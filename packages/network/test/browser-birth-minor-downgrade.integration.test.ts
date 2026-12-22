import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { SimClock } from "@thenetwork/core";
import { TAG_BY_ID } from "../../core/src/tags/ontology.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropTestDb, pgAvailable, testDb } from "../../db/test/pg.ts";
import { APPS, type AppId } from "../../platform/src/apps.ts";
import { PgPeopleStore } from "../../platform/src/pg-store.ts";
import { NetworkService } from "../service/service.ts";

const T = 180_000;
const START = Date.UTC(2026, 10, 22, 17);

let url: string;
let sql: SQL;
let seq = 0;
const nextPhone = () => `+1917555${String(4100 + ++seq).padStart(4, "0")}`;
const open: NetworkService[] = [];

const adultOnlyTag = [...TAG_BY_ID.values()].find(t => t.adultSubstance || !t.teenAllowed)!;

function makeService(clock: SimClock, instance = "browser-birth-minor") {
  const s = new NetworkService({
    url,
    clock,
    instance,
    photoStorage: null,
    log: () => {},
    env: { PLATFORM_ENV: "dev", CLEF_RATINGS: "off" },
    networks: [
      { id: "ntwrk:nyc", matchingEnabled: false },
      { id: "friendship:nyc", matchingEnabled: false },
      { id: "love:nyc", matchingEnabled: false },
      { id: "career:nyc", matchingEnabled: false },
    ],
  });
  open.push(s);
  return s;
}

async function seedAdultExtras(
  people: PgPeopleStore,
  personId: string,
  app: AppId,
  memberId: string,
  at: number,
) {
  await people.setMemberDomain({ personId, domain: "love", enabled: true, originBrand: "ntwrk", source: "onboarding", at });
  await people.setMemberDomain({ personId, domain: "career", enabled: true, originBrand: "ntwrk", source: "onboarding", at });
  await sql`
    insert into platform.member_work_modes (person_id, jobs_seeking, jobs_offering, gigs_seeking, gigs_offering, cofounder_open)
    values (${personId}::uuid, true, false, true, false, true)
    on conflict (person_id) do update set jobs_seeking = true, gigs_seeking = true, cofounder_open = true
  `;
  const existingMembership = await people.getMembership(personId, app);
  if (existingMembership) {
    await people.putMembership({
      ...existingMembership,
      profile: {
        ...existingMembership.profile,
        exchangeEnabled: true,
        workModes: { jobsSeeking: true },
        lanesPreferences: { exchangeEnabled: true, publicTags: ["interest:climbing", adultOnlyTag.id] },
      },
    });
  }
  await sql.begin(async tx => {
    await tx`select set_config('app.app_id', ${app}, true)`;
    await tx`
      insert into network.entity_tags
        (app_id, member_id, entity_type, entity_id, tag_id, facet, polarity, filter_mode, privacy_scope, provenance, confidence_pm, confirmed_by_member)
      values
        (${app}, ${memberId}, 'member', ${memberId}, ${adultOnlyTag.id}, ${adultOnlyTag.facet}, 'has', 'soft', 'shareable', 'explicit_user', 1000, true)
    `;
  });
}

async function inspectAdultResidue(personId: string, app: AppId, memberId: string) {
  const domains = await sql<{ domain: string; enabled: boolean }[]>`
    select domain, enabled from platform.member_domains
    where person_id = ${personId}::uuid and domain in ('love', 'career')
    order by domain
  `;
  const workModes = await sql`select person_id from platform.member_work_modes where person_id = ${personId}::uuid`;
  const [membership] = await sql<{ profile: Record<string, unknown> }[]>`
    select profile from platform.memberships where person_id = ${personId}::uuid and app_id = ${app}
  `;
  const memberRow = await sql.begin(async tx => {
    await tx`select set_config('app.app_id', ${app}, true)`;
    const [m] = await tx<{ age: number | null }[]>`select age from network.members where app_id = ${app} and id = ${memberId}`;
    const tags = await tx<{ tag_id: string }[]>`select tag_id from network.entity_tags where app_id = ${app} and member_id = ${memberId}`;
    return { age: m?.age ?? null, tags: tags.map(t => t.tag_id) };
  });
  return {
    restrictedEnabled: domains.filter(d => d.enabled).map(d => d.domain),
    workModesCount: workModes.length,
    hasExchangeEnabled: Boolean(membership?.profile && "exchangeEnabled" in membership.profile),
    hasWorkModesInProfile: Boolean(membership?.profile && "workModes" in membership.profile),
    memberAge: memberRow.age,
    tags: memberRow.tags,
  };
}

describe.skipIf(!pgAvailable)("browser birthdate adult-to-minor downgrade cleanup (Postgres)", () => {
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

  test("ReturnExisting browser join with minor birthDate revokes adult domains, clears adult data, and lowers member age", async () => {
    const clock = new SimClock(START);
    const s = makeService(clock, "ret-existing");
    await s.start();
    const phone = nextPhone();
    const people = new PgPeopleStore(sql);

    const adultJoin = await s.accounts.join(APPS.friendship, { e164: phone, personId: null }, {
      firstName: "Alex",
      age: 24,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.friendship.consent.text },
    });
    expect(adultJoin.ok).toBe(true);
    if (!adultJoin.ok) return;
    const { personId, memberId } = adultJoin.membership;
    await seedAdultExtras(people, personId, "friendship", memberId, clock.now());

    // Same member submits a browser join on the same app with a minor birthDate (age 16 on 2026-11-22) -> ReturnExisting
    const minorJoin = await s.accounts.join(APPS.friendship, { e164: phone, personId }, {
      firstName: "Alex",
      birthDate: 20100315,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.friendship.consent.text },
    });
    expect(minorJoin.ok).toBe(true);
    if (!minorJoin.ok) return;
    expect(minorJoin.created).toBe(false);

    const residue = await inspectAdultResidue(personId, "friendship", memberId);
    expect(residue).toEqual({
      restrictedEnabled: [],
      workModesCount: 0,
      hasExchangeEnabled: false,
      hasWorkModesInProfile: false,
      memberAge: 16,
      tags: [],
    });
  }, T);

  test("Created browser join with minor birthDate cleans up pre-existing adult memberships across other apps", async () => {
    const clock = new SimClock(START);
    const s = makeService(clock, "created-cross-app");
    await s.start();
    const phone = nextPhone();
    const people = new PgPeopleStore(sql);

    const loveJoin = await s.accounts.join(APPS.love, { e164: phone, personId: null }, {
      firstName: "Sam",
      age: 24,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.love.consent.text },
    });
    expect(loveJoin.ok).toBe(true);
    if (!loveJoin.ok) return;
    const { personId, memberId: loveMemberId } = loveJoin.membership;
    await seedAdultExtras(people, personId, "love", loveMemberId, clock.now());

    // Same person joins friendship via browser with a minor birthDate (age 16) -> Created
    const friendJoin = await s.accounts.join(APPS.friendship, { e164: phone, personId }, {
      firstName: "Sam",
      birthDate: 20100315,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.friendship.consent.text },
    });
    expect(friendJoin.ok).toBe(true);
    if (!friendJoin.ok) return;
    expect(friendJoin.created).toBe(true);

    const loveResidue = await inspectAdultResidue(personId, "love", loveMemberId);
    expect(loveResidue).toEqual({
      restrictedEnabled: [],
      workModesCount: 0,
      hasExchangeEnabled: false,
      hasWorkModesInProfile: false,
      memberAge: 16,
      tags: [],
    });
  }, T);

  test("reconcileAges on startup catches browser-birth minors whose platform.people.lowest_age stayed >= 18", async () => {
    const clock = new SimClock(START);
    const s1 = makeService(clock, "reconcile-seed");
    await s1.start();
    const phone = nextPhone();
    const people = new PgPeopleStore(sql);

    const adultJoin = await s1.accounts.join(APPS.friendship, { e164: phone, personId: null }, {
      firstName: "Riley",
      age: 24,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.friendship.consent.text },
    });
    expect(adultJoin.ok).toBe(true);
    if (!adultJoin.ok) return;
    const { personId, memberId } = adultJoin.membership;

    // Persist a minor browser birthDate while simulating pre-fix/crash residue (lowest_age remains 24, member age 24, adult extras intact)
    const saved = await people.saveSignupBirth(
      adultJoin.membership,
      phone,
      s1.accounts.phoneHash(phone),
      { birthKey: 20100315, eligibility: { initialMinorAge: 16, eligibleAt: Date.UTC(2028, 2, 15) } },
      clock.now(),
    );
    expect(saved).toBe(true);
    await seedAdultExtras(people, personId, "friendship", memberId, clock.now());
    // Also seed a birthdated adult (1990-05-15) with love/career domains + active member to prove SQL cutoff skips adults (no N+1 ageStanding)
    const adultPhone = nextPhone();
    const verifiedAdult = await s1.accounts.join(APPS.friendship, { e164: adultPhone, personId: null }, {
      firstName: "Morgan",
      birthDate: 19900515,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS.friendship.consent.text },
    });
    expect(verifiedAdult.ok).toBe(true);
    if (!verifiedAdult.ok) return;
    await seedAdultExtras(people, verifiedAdult.membership.personId, "friendship", verifiedAdult.membership.memberId, clock.now());
    await s1.close();

    // Verify lowest_age really stayed 24 before reconcileAges runs
    const [pRow] = await sql<{ lowest_age: number | null; birth_date: number | null }[]>`
      select lowest_age, birth_date from platform.people where id = ${personId}::uuid
    `;
    expect(pRow?.lowest_age).toBe(24);
    expect(pRow?.birth_date).toBe(20100315);

    const s2 = makeService(clock, "reconcile-run");
    await s2.start();
    const standingSpy = vi.spyOn(PgPeopleStore.prototype, "ageStanding");
    try {
      await s2.purge();
    } finally {
      const checkedPersonIds = standingSpy.mock.calls.map(call => call[0]);
      standingSpy.mockRestore();
      expect(checkedPersonIds).toContain(personId);
      expect(checkedPersonIds).not.toContain(verifiedAdult.membership.personId);
    }

    const residue = await inspectAdultResidue(personId, "friendship", memberId);
    expect(residue).toEqual({
      restrictedEnabled: [],
      workModesCount: 0,
      hasExchangeEnabled: false,
      hasWorkModesInProfile: false,
      memberAge: 16,
      tags: [],
    });
    const adultResidue = await inspectAdultResidue(verifiedAdult.membership.personId, "friendship", verifiedAdult.membership.memberId);
    expect(adultResidue.restrictedEnabled).toEqual(["career", "love"]);
    expect(adultResidue.memberAge).toBe(36);
  }, T);
});
