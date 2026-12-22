import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { adultForMatching, SimClock, type MemberId } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { loveProfiles } from "../../engine/src/packs/love/profile.ts";
import { reviewReason } from "../../engine/src/packs/love/rules.ts";
import { LOVE_DEFAULT_OPTIONS } from "../../engine/src/packs/love/options.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { loadSnapshot } from "../service/snapshot.ts";
import { NetworkService } from "../service/service.ts";

describe.skipIf(!pgAvailable)("0145 cross-app age_check_failed projection for love and career", () => {
  const clock = new SimClock(Date.UTC(2026, 11, 12, 16, 0, 0));
  let url = "";
  let sql: SQL;
  let service: NetworkService;

  beforeAll(async () => {
    url = await migratedDb("cross_app_age_check_failed");
    sql = new SQL(url);
    service = new NetworkService({
      url,
      clock,
      log: () => {},
      photoStorage: null,
      adapter: () => new DryRunAdapter(() => {}),
      env: { PLATFORM_ENV: "dev" },
      networks: [
        { id: "ntwrk:nyc", matchingEnabled: true },
        { id: "friendship:nyc", matchingEnabled: true },
        { id: "love:nyc", matchingEnabled: true },
        { id: "career:nyc", matchingEnabled: true },
      ],
    });
    await service.start();
  });

  afterAll(async () => {
    await service.close();
    await sql.close();
    await dropDb(url);
  });

  async function enrollMember(phone: string, firstName: string, app: "ntwrk" | "love" | "career") {
    const joined = await service.accounts.join(APPS[app], { e164: phone, personId: null }, {
      firstName,
      age: 26,
      homeCity: "nyc",
      consent: { sms: true, wording: APPS[app].consent.text },
    });
    expect(joined.ok).toBe(true);
    const person = (await service.accounts.personFor(phone))!;
    const membership = (await service.people.getMembership(person.id, app))!;
    const rt = service.runtimeFor(app, "nyc")!;
    await service.createMember(rt, membership, {
      age: 26,
      recordedAge: null,
      firstName,
      homeCity: "nyc",
    });
    return { person, membership, rt };
  }

  test("staff verify:age:fail on ntwrk propagates ageCheckFailed into love & career snapshots, console views, and Love pack rules under FORCE RLS", async () => {
    const phone = "+12125550301";
    const ntwrk = await enrollMember(phone, "Alex", "ntwrk");
    const love = await enrollMember(phone, "Alex", "love");
    const career = await enrollMember(phone, "Alex", "career");

    const nowDate = new Date(clock.now());
    // Insert a staff verify:age:fail facet ONLY on ntwrk, plus an appearance facet on love.
    await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'ntwrk', true)`;
      await tx`insert into network.facets
        (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from, observed_at)
        values ('ntwrk', ${`${ntwrk.membership.memberId}:verify:age`}, ${ntwrk.membership.memberId},
          'status', 'age check failed', ${tx.array(["verify:age:fail"], "TEXT")}, 'agent_private',
          'vouched', 'staff', 1, 'confirmed', ${nowDate}, ${nowDate})`;
    });
    await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'love', true)`;
      await tx`insert into network.facets
        (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from, observed_at)
        values ('love', ${`${love.membership.memberId}:appearance`}, ${love.membership.memberId},
          'appearance', 'rated', ${tx.array(["appearance:overall=8", "appearance:conf=0.9"], "TEXT")},
          'agent_private', 'inferred', 'photo_rater', 0.9, 'confirmed', ${nowDate}, ${nowDate})`;
    });

    // Load love snapshot strictly as network_service under FORCE RLS.
    const loveSnap = await sql.begin(async tx => {
      await tx`set local role network_service`;
      await tx`select set_config('app.app_id', 'love', true)`;
      return loadSnapshot(tx, clock.now(), { app: "love", city: "nyc" });
    });
    const loveMember = loveSnap.members.find(m => m.id === love.membership.memberId)!;
    expect(loveMember).toBeDefined();
    expect(loveMember.ageCheckFailed).toBe(true);
    expect(adultForMatching(loveMember)).toBe(false);

    const profiles = loveProfiles(loveSnap);
    const prof = profiles.get(love.membership.memberId as MemberId)!;
    expect(prof.verification).toContain("verify:age:fail");
    expect(prof.appearance).toBeUndefined();
    expect(reviewReason(prof, LOVE_DEFAULT_OPTIONS)).toBe("verification_failed");

    // Load career snapshot strictly as network_service under FORCE RLS.
    const careerSnap = await sql.begin(async tx => {
      await tx`set local role network_service`;
      await tx`select set_config('app.app_id', 'career', true)`;
      return loadSnapshot(tx, clock.now(), { app: "career", city: "nyc" });
    });
    const careerMember = careerSnap.members.find(m => m.id === career.membership.memberId)!;
    expect(careerMember).toBeDefined();
    expect(careerMember.ageCheckFailed).toBe(true);
    expect(adultForMatching(careerMember)).toBe(false);

    // Verify console views platform.matching_ages_love and platform.matching_ages_career also project age_check_failed.
    const [loveConsole] = await sql<{ age_check_failed: boolean; age_check_passed: boolean }[]>`
      select age_check_failed, age_check_passed from platform.matching_ages_love
      where member_id = ${love.membership.memberId}`;
    expect(loveConsole).toEqual({ age_check_failed: true, age_check_passed: false });

    const [careerConsole] = await sql<{ age_check_failed: boolean; age_check_passed: boolean }[]>`
      select age_check_failed, age_check_passed from platform.matching_ages_career
      where member_id = ${career.membership.memberId}`;
    expect(careerConsole).toEqual({ age_check_failed: true, age_check_passed: false });
  });

  test("age_check_carryovers preserves ageCheckFailed on love when local verify:age:fail facet is absent", async () => {
    const phone = "+12125550302";
    const love = await enrollMember(phone, "Jordan", "love");

    // Record a carryover row (as written by runtime.forget when leaving love after verify:age:fail) without any local facet.
    await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'love', true)`;
      await tx`insert into platform.age_check_carryovers (person_id, app_id)
        values (${love.person.id}::uuid, 'love') on conflict do nothing`;
    });

    const loveSnap = await sql.begin(async tx => {
      await tx`set local role network_service`;
      await tx`select set_config('app.app_id', 'love', true)`;
      return loadSnapshot(tx, clock.now(), { app: "love", city: "nyc" });
    });
    const loveMember = loveSnap.members.find(m => m.id === love.membership.memberId)!;
    expect(loveMember).toBeDefined();
    expect(loveMember.ageCheckFailed).toBe(true);
    expect(adultForMatching(loveMember)).toBe(false);
  });

  test("clean verified adult on love projects ageCheckPassed=true and ageCheckFailed=undefined", async () => {
    const phone = "+12125550303";
    const love = await enrollMember(phone, "Sam", "love");
    const nowDate = new Date(clock.now());

    await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'love', true)`;
      await tx`insert into network.facets
        (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from, observed_at)
        values ('love', ${`${love.membership.memberId}:verify:age`}, ${love.membership.memberId},
          'status', 'age check passed', ${tx.array(["verify:age:pass"], "TEXT")}, 'agent_private',
          'vouched', 'staff', 1, 'confirmed', ${nowDate}, ${nowDate})`;
    });

    const loveSnap = await sql.begin(async tx => {
      await tx`set local role network_service`;
      await tx`select set_config('app.app_id', 'love', true)`;
      return loadSnapshot(tx, clock.now(), { app: "love", city: "nyc" });
    });
    const loveMember = loveSnap.members.find(m => m.id === love.membership.memberId)!;
    expect(loveMember).toBeDefined();
    expect(loveMember.ageCheckFailed).toBeUndefined();
    expect(loveMember.ageCheckPassed).toBe(true);
    expect(adultForMatching(loveMember)).toBe(true);
  });
});
