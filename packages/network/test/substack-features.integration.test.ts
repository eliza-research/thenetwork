import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { DAY, HOUR, MINUTE, SimClock, seedVenuesForCity } from "@thenetwork/core";
import { memberQualityBand, vampireTier } from "@thenetwork/core/rules/qualityAndLeague";
import { appearanceLeak } from "../../engine/src/packs/love/appearance.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { APPS } from "../../platform/src/apps.ts";
import { LocalDiskPhotoStorage, PHOTO_CONSENT, type PhotoRater } from "../../platform/src/photos.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { photoReadinessFacetId } from "../service/readiness-coaching.ts";
import { NetworkService } from "../service/service.ts";
import { loadSnapshot } from "../service/snapshot.ts";
import type { WorkEmailDispatchRequest, WorkEmailTransport } from "../service/work-comms.ts";

const T = 120_000;
const T0 = Date.UTC(2026, 9, 10, 16);

function minimalJpeg(marker = 0x11): Uint8Array {
  const dqt = [0xff, 0xdb, 0, 4, 0, 0];
  const sos = [0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, marker, 0x34, 0x56];
  return Uint8Array.from([0xff, 0xd8, ...dqt, ...sos, 0xff, 0xd9]);
}

describe.skipIf(!pgAvailable)("Track 5 integration: Substack features end-to-end (Postgres)", () => {
  let url: string;
  let sql: SQL;
  const tempDirs: string[] = [];

  beforeAll(async () => {
    url = await migratedDb("track5_substack_features");
    sql = new SQL({ url, max: 4 });
  }, T);

  afterAll(async () => {
    await sql?.close();
    if (url) await dropDb(url);
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  test("1. readiness coaching: photoReadinessDiagnostic + classifyEmptyStateRemedy deliver leak-free coaching and exclude minors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "track5-photos-"));
    tempDirs.push(dir);
    const clock = new SimClock(T0);
    const readinessRater: PhotoRater = {
      id: "fake-clef-readiness",
      rate: async () => null,
      rateWithReadiness: async () => ({
        score: null,
        readiness: {
          ready: false,
          usablePhotoCount: 0,
          codes: ["ensure_single_adult_visible", "improve_lighting"],
          scope: "agent_private",
        },
      }),
    };
    const svc = new NetworkService({
      url,
      clock,
      env: { PLATFORM_ENV: "dev", NETWORK_ALLOW_MINORS: "1" },
      networks: [
        { id: "love:nyc", matchingEnabled: true },
        { id: "friendship:nyc", matchingEnabled: true },
        { id: "ntwrk:nyc", matchingEnabled: true },
      ],
      devMatching: ["love:nyc", "friendship:nyc", "ntwrk:nyc"],
      photoStorage: new LocalDiskPhotoStorage(dir),
      photoRater: readinessRater,
      adapter: () => new DryRunAdapter(() => {}),
      notify: false,
      log: () => {},
      publicApi: { otp: { name: "fake", send: async () => ({ code: "123456" }) } },
    });
    try {
      await svc.start();
      const lovePhone = "+12125550601";
      const minorPhone = "+12125550602";
      const sparsePhone = "+12125550603";

      const jLove = await svc.accounts.join(APPS.love, { e164: lovePhone, personId: null }, {
        firstName: "Avery", age: 29, homeCity: "nyc", consent: { sms: true, version: APPS.love.consent.version },
      });
      expect(jLove.ok).toBe(true);
      const lovePerson = (await svc.accounts.personFor(lovePhone))!.id;
      const loveMember = (await svc.people.getMembership(lovePerson, "love"))!;
      await svc.people.putMembership({ ...loveMember, profile: { ...loveMember.profile, photoConsent: PHOTO_CONSENT.version } });

      // Upload a group / poorly lit photo: rater emits readiness diagnostic even though score is null.
      const upload = await svc.photos.upload(lovePerson, "love", minimalJpeg(0x21), PHOTO_CONSENT.version);
      expect(upload.ok).toBe(true);

      const readinessRows = await sql<{ id: string; privacy_scope: string; tags: string[] }[]>`
        select id, privacy_scope, tags from network.facets
        where app_id = 'love' and member_id = ${loveMember.memberId} and id = ${photoReadinessFacetId(loveMember.memberId)}`;
      expect(readinessRows).toHaveLength(1);
      expect(readinessRows[0]!.privacy_scope).toBe("agent_private");
      expect(readinessRows[0]!.tags).toContain("photo_readiness:code=ensure_single_adult_visible");

      // Private readiness diagnostic must NEVER leak into member data export.
      const exported = await svc.accounts.exportApp(APPS.love, { e164: lovePhone, personId: lovePerson });
      expect(JSON.stringify(exported)).not.toContain("photo_readiness");

      // Minor on friendship must NEVER receive readiness coaching.
      const jMinor = await svc.accounts.join(APPS.friendship, { e164: minorPhone, personId: null }, {
        firstName: "Skyler", age: 16, homeCity: "nyc", consent: { sms: true, version: APPS.friendship.consent.version },
      });
      expect(jMinor.ok).toBe(true);
      const minorPerson = (await svc.accounts.personFor(minorPhone))!.id;
      const minorMember = (await svc.people.getMembership(minorPerson, "friendship"))!.memberId;

      // Sparse adult on ntwrk (invite-only app; no facets yet) gets enrich_facets coaching.
      const invSparse = await svc.accounts.invite(APPS.ntwrk, sparsePhone);
      expect(invSparse).toBeTruthy();
      const jSparse = await svc.accounts.join(APPS.ntwrk, { e164: sparsePhone, personId: invSparse!.personId }, {
        firstName: "Devon", age: 31, homeCity: "nyc", consent: { sms: true, version: APPS.ntwrk.consent.version },
      });
      expect(jSparse.ok).toBe(true);
      const sparsePerson = (await svc.accounts.personFor(sparsePhone))!.id;
      const sparseMember = (await svc.people.getMembership(sparsePerson, "ntwrk"))!.memberId;

      // Advance 25 hours so waiting threshold clears.
      clock.advance(25 * HOUR);

      // Paused and onlyWhenAsked adult love members must NEVER receive proactive readiness coaching.
      const pausedPhone = "+12125550604";
      const onlyAskedPhone = "+12125550605";
      for (const [ph, nm] of [[pausedPhone, "PausedAvery"], [onlyAskedPhone, "QuietAvery"]] as const) {
        const j = await svc.accounts.join(APPS.love, { e164: ph, personId: null }, {
          firstName: nm, age: 29, homeCity: "nyc", consent: { sms: true, version: APPS.love.consent.version },
        });
        expect(j.ok).toBe(true);
      }
      const pausedPerson = (await svc.accounts.personFor(pausedPhone))!.id;
      const pausedMember = (await svc.people.getMembership(pausedPerson, "love"))!.memberId;
      const onlyAskedPerson = (await svc.accounts.personFor(onlyAskedPhone))!.id;
      const onlyAskedMember = (await svc.people.getMembership(onlyAskedPerson, "love"))!.memberId;
      await sql`update network.members set participation_state = 'paused', joined_at = ${new Date(T0)} where app_id = 'love' and id = ${pausedMember}`;
      await sql`update network.members set prefs = jsonb_set(prefs, '{onlyWhenAsked}', 'true'::jsonb), joined_at = ${new Date(T0)} where app_id = 'love' and id = ${onlyAskedMember}`;

      const loveRt = svc.runtimeFor("love", "nyc")!;
      // Proactive readiness coaching is OFF by default during regular tick unless NETWORK_READINESS_COACHING=1.
      await svc.tick();
      const beforeOptIn = await sql`select id from network.messages where app_id = 'love' and type = 'readiness_coaching'`;
      expect(beforeOptIn).toHaveLength(0);

      const deliveredLove = await svc.proactiveReadinessCoachingTick(loveRt);
      expect(deliveredLove).toBe(1);
      // Paused & onlyWhenAsked members got 0 coaching messages.
      const suppressedCoaching = await sql`select id from network.messages where app_id = 'love' and member_id in (${pausedMember}, ${onlyAskedMember}) and type = 'readiness_coaching'`;
      expect(suppressedCoaching).toHaveLength(0);
      // Idempotent within the same 7-day bucket.
      expect(await svc.proactiveReadinessCoachingTick(loveRt)).toBe(0);

      const loveMsgs = await sql<{ body: string; type: string }[]>`
        select body, type from network.messages
        where app_id = 'love' and member_id = ${loveMember.memberId} and type = 'readiness_coaching'`;
      expect(loveMsgs).toHaveLength(1);
      expect(loveMsgs[0]!.body).toContain("solo shots");
      expect(loveMsgs[0]!.body).toContain("natural daylight");
      expect(appearanceLeak(loveMsgs[0]!.body)).toBeNull();

      const friendshipRt = svc.runtimeFor("friendship", "nyc")!;
      expect(await svc.proactiveReadinessCoachingTick(friendshipRt)).toBe(0);
      const minorMsgs = await sql`select id from network.messages where app_id = 'friendship' and member_id = ${minorMember} and type = 'readiness_coaching'`;
      expect(minorMsgs).toHaveLength(0);

      const ntwrkRt = svc.runtimeFor("ntwrk", "nyc")!;
      const sparseEval = await svc.evaluateMemberReadinessCoaching(ntwrkRt, sparseMember, { densityTier: "sparse" });
      expect(sparseEval.remedy?.stage).toBe("readiness_coaching");
      expect(sparseEval.remedy?.remedyKind).toBe("enrich_facets");
      expect(sparseEval.text).toBeTruthy();

      // Deleting photos removes the stored photo_readiness facet cleanly.
      await svc.photos.deleteFor(lovePerson, "love");
      const remaining = await sql`select id from network.facets where app_id = 'love' and id = ${photoReadinessFacetId(loveMember.memberId)}`;
      expect(remaining).toHaveLength(0);
    } finally {
      await svc.close();
    }
  }, T);

  test("2. snapshot anti-gaming telemetry: real DB-backed vampireByMember & qualityByMember signals (fail-safe defaults, minors excluded)", async () => {
    const clock = new SimClock(T0 + 2 * DAY);
    const svc = new NetworkService({
      url,
      clock,
      env: { PLATFORM_ENV: "dev", NETWORK_ALLOW_MINORS: "1" },
      networks: [{ id: "friendship:nyc" }],
      adapter: () => new DryRunAdapter(() => {}),
      notify: false,
      log: () => {},
      publicApi: { otp: { name: "fake", send: async () => ({ code: "123456" }) } },
    });
    try {
      await svc.start();
      const joinAdult = async (phone: string, name: string, age = 30) => {
        const res = await svc.accounts.join(APPS.friendship, { e164: phone, personId: null }, {
          firstName: name, age, homeCity: "nyc", consent: { sms: true, version: APPS.friendship.consent.version },
        });
        expect(res.ok).toBe(true);
        const personId = (await svc.accounts.personFor(phone))!.id;
        const memberId = (await svc.people.getMembership(personId, "friendship"))!.memberId;
        return { personId, memberId, phone };
      };

      const vampire = await joinAdult("+12125550611", "Vamp", 32);
      const peer1 = await joinAdult("+12125550612", "PeerOne", 31);
      const peer2 = await joinAdult("+12125550613", "PeerTwo", 30);
      const sybil = await joinAdult("+12125550614", "Syb", 29);
      const clean = await joinAdult("+12125550615", "Clean", 28);
      const teen = await joinAdult("+12125550616", "Teen", 16);

      const now = clock.now();
      // Give `vampire` 5 completed intros in last 90d, 0 positive votes, 3 asymmetric negative votes,
      // plus 1 mutual-negative opp (should NOT be counted as asymmetric!) and a hype pitch facet.
      for (let i = 1; i <= 5; i++) {
        const oppId = `opp-vamp-${i}`;
        const createdAt = new Date(now - i * DAY);
        await sql`insert into network.opportunities (app_id, id, kind, state, source, city, objective, created_at, updated_at)
          values ('friendship', ${oppId}, 'intro', 'COMPLETED', 'engine', 'nyc', 'Coffee', ${createdAt}, ${createdAt})`;
        await sql`insert into network.participations (app_id, opportunity_id, member_id, role, status)
          values ('friendship', ${oppId}, ${vampire.memberId}, 'participant', 'attended'),
                 ('friendship', ${oppId}, ${i <= 3 ? peer1.memberId : peer2.memberId}, 'participant', 'attended')`;
      }
      // 3 asymmetric negative votes about vampire (counterpart did NOT receive negative from vampire)
      for (let i = 1; i <= 3; i++) {
        await sql`insert into network.feedback (app_id, from_id, opportunity_id, about_id, sentiment, at)
          values ('friendship', ${peer1.memberId}, ${`opp-vamp-${i}`}, ${vampire.memberId}, 'negative', ${new Date(now - i * DAY)})`;
      }
      // 1 mutual negative on opp-vamp-4 (NOT asymmetric)
      await sql`insert into network.feedback (app_id, from_id, opportunity_id, about_id, sentiment, at)
        values ('friendship', ${peer2.memberId}, 'opp-vamp-4', ${vampire.memberId}, 'negative', ${new Date(now - 4 * DAY)}),
               ('friendship', ${vampire.memberId}, 'opp-vamp-4', ${peer2.memberId}, 'negative', ${new Date(now - 4 * DAY)})`;
      // Hype pitch facet on vampire -> unverifiedHype: true
      await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, confidence, status, valid_from)
        values ('friendship', ${`${vampire.memberId}:hype`}, ${vampire.memberId}, 'fact', 'pitch cue', ${sql.array(["hv:hype:pitch"], "TEXT")}, 'agent_private', 'inferred', 0.9, 'confirmed', ${new Date(now)})`;

      // Flag `sybil` via banned_media_hashes -> sybilFlagged: true
      await sql`insert into platform.banned_media_hashes (sha256_hex, person_id, banned_at)
        values ('deadbeef00000000000000000000000000000000000000000000000000000001', ${sybil.personId}, ${now})`;

      // Give `peer2` 2 no-shows with 0 attended -> chronicLowEffort: true
      for (let i = 1; i <= 2; i++) {
        const oppId = `opp-flake-${i}`;
        const createdAt = new Date(now - i * DAY);
        await sql`insert into network.opportunities (app_id, id, kind, state, source, city, objective, created_at, updated_at)
          values ('friendship', ${oppId}, 'intro', 'COMPLETED', 'engine', 'nyc', 'Walk', ${createdAt}, ${createdAt})`;
        await sql`insert into network.participations (app_id, opportunity_id, member_id, role, status)
          values ('friendship', ${oppId}, ${peer2.memberId}, 'participant', 'no_show')`;
      }
      // Even if a hype facet exists on a minor, snapshot must NEVER emit quality/vampire telemetry for minors.
      await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, confidence, status, valid_from)
        values ('friendship', ${`${teen.memberId}:hype`}, ${teen.memberId}, 'fact', 'pitch cue', ${sql.array(["hv:hype:pitch"], "TEXT")}, 'agent_private', 'inferred', 0.9, 'confirmed', ${new Date(now)})`;

      const snap = await loadSnapshot(sql, now, { app: "friendship", city: "nyc" });

      expect(snap.vampireByMember?.[vampire.memberId]).toEqual({
        introsReceived90d: 5,
        positiveCounterpartVotes90d: 0,
        asymmetricNegativeVotes90d: 3,
        pitchSignals90d: 1,
        distinctSelfPromoReports90d: 0,
      });
      expect(vampireTier(5, 0, 3, 1, 0)).toBe("VampireQuarantined");

      expect(snap.qualityByMember?.[vampire.memberId]?.unverifiedHype).toBe(true);
      expect(snap.qualityByMember?.[vampire.memberId]?.chronicLowEffort).toBe(true);

      const sybQ = snap.qualityByMember?.[sybil.memberId];
      expect(sybQ?.sybilFlagged).toBe(true);
      expect(memberQualityBand(
        sybQ!.provenanceScore, sybQ!.specificityScore, sybQ!.hygieneScore, sybQ!.completionScore,
        sybQ!.voipOrPumping, sybQ!.sybilFlagged, sybQ!.chronicLowEffort, sybQ!.unverifiedHype,
      )).toBe("Q0Quarantine");

      // Clean member with zero signals stays fail-safe (not falsely flagged).
      expect(snap.qualityByMember?.[clean.memberId]).toBeUndefined();
      expect(snap.vampireByMember?.[clean.memberId]).toBeUndefined();

      // Minor is strictly excluded from qualityByMember and vampireByMember.
      expect(snap.qualityByMember?.[teen.memberId]).toBeUndefined();
      expect(snap.vampireByMember?.[teen.memberId]).toBeUndefined();
    } finally {
      await svc.close();
    }
  }, T);

  test("3. monthly gatherings un-hardcoded across cities (SF/LA) and apps (friendship/love) while keeping teen/safety/RLS rules intact", async () => {
    const clock = new SimClock(Date.UTC(2026, 9, 9, 16));
    const svc = new NetworkService({
      url,
      clock,
      env: { PLATFORM_ENV: "dev", NETWORK_ALLOW_MINORS: "1" },
      networks: [
        { id: "ntwrk:nyc", matchingEnabled: false },
        { id: "friendship:sf", matchingEnabled: true },
        { id: "love:la", matchingEnabled: false },
      ],
      devMatching: ["friendship:sf"],
      tokens: "admin@ntwrk:tok-ntwrk,admin@friendship:tok-friend,admin@love:tok-love,reviewer@friendship:tok-friend-rev",
      consoleToken: "tok-friend",
      adapter: () => new DryRunAdapter(() => {}),
      notify: false,
      log: () => {},
      publicApi: { otp: { name: "fake", send: async () => ({ code: "123456" }) } },
    });
    const call = (route: string, token: string, data?: object, staff = "ops@example.test") =>
      svc.fetch(new Request(`http://localhost${route}`, {
        method: data ? "POST" : "GET",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
          "x-network-staff-id": staff,
        },
        ...(data ? { body: JSON.stringify(data) } : {}),
      }));
    try {
      await svc.start();
      // Pick verified public seed venues in SF and LA that can hold >= 10 people during weekend afternoon.
      const sfVenue = seedVenuesForCity("sf").find(v => v.public && v.status === "active" && v.walkInGroupCapacity >= 10 && v.hours.some(h => h.weekday === 5 && h.openMin <= 13 * 60 && h.closeMin >= 16 * 60))!;
      const laVenue = seedVenuesForCity("la").find(v => v.public && v.status === "active" && v.walkInGroupCapacity >= 10 && v.hours.some(h => h.weekday === 5 && h.openMin <= 13 * 60 && h.closeMin >= 16 * 60))!;
      expect(sfVenue).toBeTruthy();
      expect(laVenue).toBeTruthy();

      // Saturday Oct 10, 2026 13:00-15:00 PDT = 20:00-22:00 UTC.
      const startsAt = Date.UTC(2026, 9, 10, 20);
      const sfDraft = { month: "2026-10", venue: { kind: "curated", id: sfVenue.id }, startsAt, endsAt: startsAt + 2 * HOUR, capacity: 10 };
      const laDraft = { month: "2026-10", venue: { kind: "curated", id: laVenue.id }, startsAt, endsAt: startsAt + 2 * HOUR, capacity: 10 };

      // Role & cross-app auth still enforced.
      expect((await call("/apps/friendship/gatherings?city=sf", "tok-friend-rev", sfDraft)).status).toBe(403);
      expect((await call("/apps/friendship/gatherings?city=sf", "tok-ntwrk", sfDraft)).status).toBe(403);

      // Create & approve gathering on friendship:sf!
      const sfCreated = await call("/apps/friendship/gatherings?city=sf", "tok-friend", sfDraft);
      expect(sfCreated.status).toBe(201);
      const { gathering: sfG } = await sfCreated.json() as { gathering: any };
      expect(sfG).toMatchObject({ app: "friendship", city: "sf", status: "draft", revision: 0, venue: { id: sfVenue.id, name: sfVenue.name } });

      const sfApproved = await call(`/apps/friendship/gatherings/${sfG.id}/review?city=sf`, "tok-friend", { revision: 0, decision: "approve" });
      expect(sfApproved.status).toBe(200);
      expect((await sfApproved.json()).gathering).toMatchObject({ id: sfG.id, status: "approved", revision: 1, app: "friendship", city: "sf" });

      // Create gathering on love:la too!
      const laCreated = await call("/apps/love/gatherings?city=la", "tok-love", laDraft);
      expect(laCreated.status).toBe(201);
      expect((await laCreated.json()).gathering).toMatchObject({ app: "love", city: "la", status: "draft" });

      // Verify RLS isolation: ntwrk:nyc sees neither SF nor LA gathering.
      const nycList = await (await call("/apps/ntwrk/gatherings?city=nyc", "tok-ntwrk")).json() as { gatherings: any[] };
      expect(nycList.gatherings).toEqual([]);

      // Verify teen safety on friendship:sf: 16yo minor is NEVER eligible for adult gathering priority.
      const adultJoin = await svc.accounts.join(APPS.friendship, { e164: "+14155550621", personId: null }, {
        firstName: "Maya", age: 29, homeCity: "sf", consent: { sms: true, version: APPS.friendship.consent.version },
      });
      const teenJoin = await svc.accounts.join(APPS.friendship, { e164: "+14155550622", personId: null }, {
        firstName: "Leo", age: 16, homeCity: "sf", consent: { sms: true, version: APPS.friendship.consent.version },
      });
      expect([adultJoin.ok, teenJoin.ok]).toEqual([true, true]);
      const adultPerson = (await svc.accounts.personFor("+14155550621"))!.id;
      const teenPerson = (await svc.accounts.personFor("+14155550622"))!.id;
      const adultMember = (await svc.people.getMembership(adultPerson, "friendship"))!.memberId;
      const teenMember = (await svc.people.getMembership(teenPerson, "friendship"))!.memberId;

      // Opt adult into events and activate both members in runtime state.
      await sql`update network.members set prefs = jsonb_set(jsonb_set(prefs, '{categoriesOptIn}', '["social","events"]'::jsonb), '{formats}', '["one_to_one","event"]'::jsonb)
        where app_id = 'friendship' and id in (${adultMember}, ${teenMember})`;
      const sfRt = svc.runtimeFor("friendship", "sf")!;
      await sfRt.unitOfWork(net => {
        for (const id of [adultMember, teenMember]) {
          const st = net.exportState();
          const m = st.members.find(x => x.id === id);
          if (m) m.stage = "active";
          net.importState(st);
        }
      });

      const prioRes = await call(`/apps/friendship/gatherings/${sfG.id}/priority?city=sf&revision=1`, "tok-friend");
      expect(prioRes.status).toBe(200);
      const { items } = await prioRes.json() as { items: string[] };
      expect(items).toContain(adultMember);
      expect(items).not.toContain(teenMember);
    } finally {
      await svc.close();
    }
  }, T);

  test("4. self-serve peon.biz employer work-email OTP verification grants career:verified while keeping admin verify intact", async () => {
    const clock = new SimClock(T0 + 5 * DAY);
    const sentEmails: WorkEmailDispatchRequest[] = [];
    const transport: WorkEmailTransport = {
      async send(req) {
        sentEmails.push(req);
        return { ok: true, id: `em_${sentEmails.length}`, sentAt: clock.now() };
      },
    };
    const svc = new NetworkService({
      url,
      clock,
      env: { PLATFORM_ENV: "dev", NETWORK_ALLOW_MINORS: "1" },
      networks: [{ id: "career:nyc", matchingEnabled: false }],
      tokens: "admin@career:tok-career-adm",
      workEmailTransport: transport,
      adapter: () => new DryRunAdapter(() => {}),
      notify: false,
      log: () => {},
      publicApi: { otp: { name: "fake", send: async () => ({ code: "123456" }) } },
    });
    const careerHost = "peon.biz";
    const api = (path: string, body: object, cookie?: string) =>
      svc.publicFetch(new Request(`http://${careerHost}${path}`, {
        method: "POST",
        headers: {
          host: careerHost,
          "content-type": "application/json",
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      }));
    const signInAndJoin = async (phone: string, firstName: string, age: number) => {
      expect((await api("/api/auth/otp/start", { phone })).status).toBe(200);
      const ver = await api("/api/auth/otp/verify", { phone, code: "123456" });
      expect(ver.status).toBe(200);
      const setCookie = ver.headers.get("set-cookie") ?? "";
      const cookie = setCookie.split(";")[0]!;
      const joined = await api("/api/join", {
        firstName,
        age,
        homeCity: "nyc",
        consent: { sms: true, version: APPS.career.consent.version },
      }, cookie);
      expect(joined.status).toBe(200);
      const personId = (await svc.accounts.personFor(phone))!.id;
      const memberId = (await svc.people.getMembership(personId, "career"))!.memberId;
      return { cookie, personId, memberId };
    };

    try {
      await svc.start();
      const mgr = await signInAndJoin("+12125550631", "Jordan", 34);
      const minor = await signInAndJoin("+12125550632", "Taylor", 16);
      const adminMgr = await signInAndJoin("+12125550633", "Morgan", 36);

      // Unauthenticated request rejected.
      expect((await api("/api/employer/verify/start", { company: "Acme Corp", email: "jordan@acme.com" })).status).toBe(401);

      // Minor rejected before sending email.
      const minorRes = await api("/api/employer/verify/start", { company: "Acme Corp", email: "taylor@acme.com" }, minor.cookie);
      expect(minorRes.status).toBe(403);
      expect(await minorRes.json()).toEqual({ ok: false, error: "adults_only" });
      expect(sentEmails).toHaveLength(0);

      // Free consumer domains rejected.
      for (const freeEmail of ["jordan@gmail.com", "jordan@yahoo.com", "jordan@outlook.com", "jordan@icloud.com", "jordan@proton.me"]) {
        const res = await api("/api/employer/verify/start", { company: "Acme Corp", email: freeEmail }, mgr.cookie);
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ ok: false, error: "free_email_domain" });
      }
      expect(sentEmails).toHaveLength(0);

      // Mismatched company domain rejected.
      const mismatchRes = await api("/api/employer/verify/start", { company: "Acme Corp", email: "jordan@unrelated.io" }, mgr.cookie);
      expect(mismatchRes.status).toBe(400);
      expect(await mismatchRes.json()).toEqual({ ok: false, error: "company_domain_mismatch" });
      expect(sentEmails).toHaveLength(0);

      // Security regression: spoofing OpenAI with an attacker-controlled companyDomain MUST be rejected.
      const spoofRes = await api("/api/employer/verify/start", {
        company: "OpenAI",
        companyDomain: "attacker-owned.xyz",
        email: "jordan@attacker-owned.xyz",
      }, mgr.cookie);
      expect(spoofRes.status).toBe(400);
      expect(await spoofRes.json()).toEqual({ ok: false, error: "company_domain_mismatch" });
      expect(sentEmails).toHaveLength(0);

      // Valid corporate email matching company issues time-bounded OTP via WorkEmailTransport.
      const startRes = await api("/api/employer/verify/start", {
        company: "Acme Corp",
        companyDomain: "acme.com",
        email: "jordan@acme.com",
      }, mgr.cookie);
      expect(startRes.status).toBe(200);
      const startBody = await startRes.json() as { ok: true; challengeId: string; domain: string; expiresAt: number };
      expect(startBody).toMatchObject({ ok: true, domain: "acme.com" });
      expect(sentEmails).toHaveLength(1);
      const code1Match = /\b(\d{6})\b/.exec(sentEmails[0]!.text ?? "");
      expect(code1Match).toBeTruthy();
      const code1 = code1Match![1]!;

      // Stored row has hashed email and hashed code (no plaintext code or email in DB).
      const [dbRow] = await sql<{ email_hash: string; code_hash: string; email_domain: string }[]>`
        select email_hash, code_hash, email_domain from network.employer_email_verifications
        where app_id = 'career' and id = ${startBody.challengeId}::uuid`;
      expect(dbRow!.email_domain).toBe("acme.com");
      expect(dbRow!.email_hash).not.toContain("jordan@acme.com");
      expect(dbRow!.code_hash).not.toBe(code1);

      // Wrong code rejected.
      const wrongCode = code1 === "000000" ? "111111" : "000000";
      const badConfirm = await api("/api/employer/verify/confirm", { email: "jordan@acme.com", code: wrongCode }, mgr.cookie);
      expect(badConfirm.status).toBe(400);
      expect(await badConfirm.json()).toEqual({ ok: false, error: "invalid_code" });

      // Expired code rejected after TTL passes.
      clock.advance(16 * MINUTE);
      const expiredConfirm = await api("/api/employer/verify/confirm", { email: "jordan@acme.com", code: code1 }, mgr.cookie);
      expect(expiredConfirm.status).toBe(400);
      expect(await expiredConfirm.json()).toEqual({ ok: false, error: "expired" });

      // Issue a fresh OTP and confirm within window -> grants career:verified!
      const start2 = await api("/api/employer/verify/start", {
        company: "Acme Corp",
        email: "jordan@acme.com",
      }, mgr.cookie);
      expect(start2.status).toBe(200);
      expect(sentEmails).toHaveLength(2);
      const code2 = /\b(\d{6})\b/.exec(sentEmails[1]!.text ?? "")![1]!;

      const confirmRes = await api("/api/employer/verify/confirm", { email: "jordan@acme.com", code: code2 }, mgr.cookie);
      expect(confirmRes.status).toBe(200);
      expect(await confirmRes.json()).toMatchObject({ ok: true, company: "Acme Corp", domain: "acme.com" });

      // Replay of consumed OTP is refused.
      const replay = await api("/api/employer/verify/confirm", { email: "jordan@acme.com", code: code2 }, mgr.cookie);
      expect(replay.status).toBe(400);
      expect(await replay.json()).toEqual({ ok: false, error: "no_pending_challenge" });

      // Snapshot reflects career:verified + career:company:acme_corp + career:domain:acme.com!
      const snap = await loadSnapshot(sql, clock.now(), { app: "career", city: "nyc" });
      const mgrTags = snap.facets.filter(f => f.memberId === mgr.memberId).flatMap(f => f.tags);
      expect(mgrTags).toContain("career:verified");
      expect(mgrTags).toContain("career:company:acme_corp");
      expect(mgrTags).toContain("career:domain:acme.com");

      // Manual admin POST /apps/career/employers/:memberId/verify remains 100% intact.
      const manual = await svc.fetch(new Request(`http://localhost/apps/career/employers/${encodeURIComponent(adminMgr.memberId)}/verify`, {
        method: "POST",
        headers: { authorization: "Bearer tok-career-adm", "content-type": "application/json" },
        body: JSON.stringify({ company: "Beta Labs", note: "verified manually by staff" }),
      }));
      expect(manual.status).toBe(200);
      expect(await manual.json()).toEqual({ ok: true });
      const snap2 = await loadSnapshot(sql, clock.now(), { app: "career", city: "nyc" });
      expect(snap2.facets.filter(f => f.memberId === adminMgr.memberId).flatMap(f => f.tags)).toContain("career:verified");
    } finally {
      await svc.close();
    }
  }, T);
});
