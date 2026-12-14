import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { PgTrajectoryKeyRing } from "../../core/src/trajectory/keyring.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { migrate } from "../../db/migrate.ts";
import { APPS } from "../src/apps.ts";
import { createPublicApi } from "../src/api.ts";
import { Accounts, parseAttribution } from "../src/accounts.ts";
import { PgPeopleStore } from "../src/pg-store.ts";
import { replayPrivacy } from "../../../deploy/backup/privacy-replay.ts";
import { dropDb, migratedDb, pgAvailable } from "./pg.ts";

const pgUrls: string[] = [];
afterAll(async () => {
  await Promise.allSettled(pgUrls.map(u => dropDb(u)));
});

describe("parseAttribution cutover fields", () => {
  test("accepts qrCode, mcCode, desireLane, entrySurface and backfills qrCode from qrBatch", () => {
    const parsed = parseAttribution({
      utmSource: "ig",
      utmCampaign: "nyc_live",
      qrBatch: "COAST-001",
      mcCode: "MC-NYC-1",
      desireLane: "dating",
      entrySurface: "web",
      landingPath: "/join",
    });
    expect(parsed).toEqual({
      utmSource: "ig",
      utmCampaign: "nyc_live",
      qrBatch: "COAST-001",
      qrCode: "COAST-001",
      mcCode: "MC-NYC-1",
      desireLane: "dating",
      entrySurface: "web",
      landingPath: "/join",
    });
  });
});

describe.skipIf(!pgAvailable)("GDPR DEK crypto-shredding on deleteAll and replayPrivacy", () => {
  test("deleteAll deletes analytics.trajectory_deks and nulls person_id in analytics.trajectory_manifests and platform.signup_attribution", async () => {
    const url = await migratedDb("cutover_erasure_dek");
    pgUrls.push(url);
    const store = new PgPeopleStore(url);
    const sql = new SQL({ url, max: 1 });
    try {
      const codes = new Map<string, string>();
      const api = createPublicApi({
        store,
        otp: {
          name: "test_capture",
          async send(e164) {
            const code = "246810";
            codes.set(e164, code);
            return { code };
          },
        },
        env: { PLATFORM_ENV: "dev" },
        minStartMs: 0,
        minVerifyMs: 0,
        log: () => {},
      });

      const phone = "+12125550109";
      const startRes = (await api.fetch(
        new Request("http://localhost:5104/api/auth/otp/start", {
          method: "POST",
          headers: { host: "localhost:5104", "content-type": "application/json" },
          body: JSON.stringify({ phone }),
        }),
      ))!;
      expect(startRes.status).toBe(200);
      const verifyRes = (await api.fetch(
        new Request("http://localhost:5104/api/auth/otp/verify", {
          method: "POST",
          headers: { host: "localhost:5104", "content-type": "application/json" },
          body: JSON.stringify({ phone, code: codes.get(phone) }),
        }),
      ))!;
      expect(verifyRes.status).toBe(200);
      const cookie = verifyRes.headers.get("set-cookie")!.split(";")[0]!;
      const joinRes = (await api.fetch(
        new Request("http://localhost:5104/api/join", {
          method: "POST",
          headers: { host: "localhost:5104", "content-type": "application/json", cookie },
          body: JSON.stringify({
            firstName: "ShredMe",
            birthdate: "1995-04-04",
            consent: { sms: true, wording: APPS.friends.consent.text },
          }),
        }),
      ))!;
      expect(joinRes.status).toBe(200);

      const person = await api.accounts.personFor(phone);
      expect(person).toBeDefined();
      const personId = person!.id;
      const membership = await store.getMembership(personId, "friends");
      expect(membership).toBeDefined();

      const traceId = `tr_${randomUUID()}`;
      await sql`insert into analytics.trajectory_deks (person_id, key_version, wrapped_dek)
        values (${personId}::uuid, 1, ${Buffer.from("wrapped-dek-secret")})`;
      await sql`insert into analytics.trajectory_manifests
          (trace_id, app_id, city, kind, entity_type, entity_id, person_id, status, model, span_count, input_tokens, output_tokens, cost_micros, duration_ms, flags, storage_driver, object_key, byte_offset, byte_length, started_at)
        values
          (${traceId}, 'friends', 'nyc', 'llm', 'member', ${membership!.memberId}, ${personId}::uuid, 'ok', 'gpt-6-luna', 1, 100, 50, 250, 400, '{}', 'local', 'friends/2026-11-29/chunk.ndjson.zst', 0, 512, now())`;
      await sql`insert into platform.signup_attribution (app_id, member_id, person_id, is_adult_verified, utm_source, utm_campaign, entry_surface)
        values ('friends', ${membership!.memberId}, ${personId}::uuid, true, 'ig', 'nyc_live', 'web')`;

      const delRes = (await api.fetch(
        new Request("http://localhost:5104/api/me/delete", {
          method: "POST",
          headers: { host: "localhost:5104", "content-type": "application/json", cookie },
          body: JSON.stringify({ scope: "all" }),
        }),
      ))!;
      expect(delRes.status).toBe(200);

      const deks = await sql`select * from analytics.trajectory_deks where person_id = ${personId}::uuid`;
      expect(deks).toHaveLength(0);

      const lateWriter = new PgTrajectoryKeyRing({ sql: sql, clock: new SimClock(1), masterKey: "a".repeat(40) });
      expect(await lateWriter.getOrCreateDek({ personId, dayKey: "2026-12-11" })).toBe("redacted");
      const [manifest] = await sql<{ trace_id: string; person_id: string | null }[]>`
        select trace_id, person_id::text from analytics.trajectory_manifests where trace_id = ${traceId}`;
      expect(manifest).toEqual({ trace_id: traceId, person_id: null });

      const [attr] = await sql<{ member_id: string; person_id: string | null }[]>`
        select member_id, person_id::text from platform.signup_attribution where app_id = 'friends' and member_id = ${membership!.memberId}`;
      expect(attr).toEqual({ member_id: membership!.memberId, person_id: null });
    } finally {
      await sql.close();
      await store.close();
    }
  }, 120_000);

  test("deleteAll scrubs all 5 member/person tables: calendar_invites, external_prospects, external_sourcing_tickets, external_events, and work_intros", async () => {
    const url = await migratedDb("cutover_erasure_5tables");
    pgUrls.push(url);
    const store = new PgPeopleStore(url);
    const sql = new SQL({ url, max: 1 });
    try {
      const codes = new Map<string, string>();
      const api = createPublicApi({
        store,
        otp: {
          name: "test_capture",
          async send(e164) {
            const code = "135790";
            codes.set(e164, code);
            return { code };
          },
        },
        env: { PLATFORM_ENV: "dev" },
        minStartMs: 0,
        minVerifyMs: 0,
        log: () => {},
      });

      const phone = "+12125550177";
      const startRes = (await api.fetch(new Request("http://localhost:5104/api/auth/otp/start", {
        method: "POST",
        headers: { host: "localhost:5104", "content-type": "application/json" },
        body: JSON.stringify({ phone }),
      })))!;
      expect(startRes.status).toBe(200);
      const verifyRes = (await api.fetch(new Request("http://localhost:5104/api/auth/otp/verify", {
        method: "POST",
        headers: { host: "localhost:5104", "content-type": "application/json" },
        body: JSON.stringify({ phone, code: codes.get(phone) }),
      })))!;
      expect(verifyRes.status).toBe(200);
      const cookie = verifyRes.headers.get("set-cookie")!.split(";")[0]!;
      const joinRes = (await api.fetch(new Request("http://localhost:5104/api/join", {
        method: "POST",
        headers: { host: "localhost:5104", "content-type": "application/json", cookie },
        body: JSON.stringify({
          firstName: "EraseFive",
          birthdate: "1993-06-15",
          consent: { sms: true, wording: APPS.friends.consent.text },
        }),
      })))!;
      expect(joinRes.status).toBe(200);

      const person = await api.accounts.personFor(phone);
      expect(person).toBeDefined();
      const personId = person!.id;
      const phoneHash = api.accounts.phoneHash(phone);
      const membership = await store.getMembership(personId, "friends");
      expect(membership).toBeDefined();
      const memberId = membership!.memberId;

      // Seed backing network.members + venue + all 5 tables
      await sql`
        insert into network.members (app_id, id, person_id, name, home_city, account_status, age)
        values ('friends', ${memberId}, ${personId}::uuid, 'EraseFive', 'nyc', 'active', 33)
        on conflict (app_id, id) do nothing
      `;
      const now = Date.now();
      const startAt = new Date(now + 48 * 3_600_000);
      const endAt = new Date(now + 50 * 3_600_000);
      await sql`
        insert into platform.venues (id, city, neighborhood, name, lat, lon, is_public, category, price_tier, walk_in_group_capacity, status)
        values ('v-erase-1', 'nyc', 'SoHo', 'Erase Test Cafe', 40.72, -74.0, true, 'cafe', 1, 10, 'active')
        on conflict (id) do nothing
      `;

      // 1. platform.calendar_invites
      const tokenHash = "a".repeat(64);
      await sql`
        insert into platform.calendar_invites
          (app_id, token_hash, member_id, phone_hash, network_id, opportunity_id, meeting_at, schedule_revision, issued_at, expires_at)
        values
          ('friends', ${tokenHash}, ${memberId}, ${phoneHash}, 'friends:nyc', 'opp-cal-erase', ${startAt}, 0, ${new Date(now)}, ${new Date(now + 900_000)})
      `;

      // 2. platform.external_prospects + 3. platform.external_sourcing_tickets (under slop RLS)
      await sql.begin(async tx => {
        await tx`select set_config('app.current_app', 'slop', true), set_config('app.app_id', 'slop', true)`;
        await tx`
          insert into platform.external_prospects
            (id, city, source_platform, assigned_persona_id, dedupe_hash, phone_hash, first_name, stated_age, gender, consent_state, expires_at, converted_member_id)
          values
            ('pros-erase-1', 'nyc', 'hinge', 'nyc-f', 'dedupe-erase-1', ${phoneHash}, 'EraseFive', 33, 'woman', 'intro_single_only', ${new Date(now + 10 * 86_400_000)}, ${memberId})
        `;
        await tx`
          insert into platform.external_sourcing_tickets
            (id, city, app_id, member_id, prospect_id, assigned_persona_id, state)
          values
            ('tkt-erase-1', 'nyc', 'slop', ${memberId}, 'pros-erase-1', 'nyc-f', 'scouting')
        `;
      });

      // 4. platform.external_events (anchor is memberId)
      await sql`
        insert into platform.external_events
          (id, city, app_id, source, platform, title, venue_id, is_public, start_at, end_at, anchor_member_id, confirmed_network_anchors, confirmed_network_total, approved_external_cap, external_crowd_disclosed, review_approved, status)
        values
          ('ev-erase-anchor-1', 'nyc', 'friends', 'host_native', 'luma', 'Anchor Erasure Event', 'v-erase-1', true, ${startAt}, ${endAt}, ${memberId}, 1, 1, 5, true, true, 'published')
      `;

      // 5. network.work_intros + network.opportunities + network.participations
      await sql.begin(async tx => {
        await tx`select set_config('app.app_id', 'friends', true)`;
        await tx`
          insert into network.opportunities (app_id, id, kind, category, city, objective, state, meeting_at)
          values ('friends', 'opp-wi-erase-1', 'intro', 'professional', 'nyc', 'Erasure work intro test', 'SCHEDULED', ${startAt})
        `;
        await tx`
          insert into network.participations (app_id, opportunity_id, member_id, role, status)
          values ('friends', 'opp-wi-erase-1', ${memberId}, 'participant', 'confirmed')
        `;
        await tx`
          insert into network.work_intros (opportunity_id, app_id, channel, meet_url, stage)
          values ('opp-wi-erase-1', 'friends', 'scheduled_video', 'https://meet.ntwrk.party/room/erase', 'introduced')
        `;
      });

      const delRes = (await api.fetch(new Request("http://localhost:5104/api/me/delete", {
        method: "POST",
        headers: { host: "localhost:5104", "content-type": "application/json", cookie },
        body: JSON.stringify({ scope: "all" }),
      })))!;
      expect(delRes.status).toBe(200);

      // Verify ALL 5 tables are cleanly wiped/scrubbed
      expect(await sql`select * from platform.calendar_invites where member_id = ${memberId} or phone_hash = ${phoneHash}`).toHaveLength(0);

      const slopChecks = await sql.begin(async tx => {
        await tx`select set_config('app.current_app', 'slop', true), set_config('app.app_id', 'slop', true)`;
        return {
          prospects: await tx`select * from platform.external_prospects where id = 'pros-erase-1'`,
          tickets: await tx`select * from platform.external_sourcing_tickets where id = 'tkt-erase-1'`,
          suppressions: await tx`select reason, permanent from platform.external_prospect_suppressions where dedupe_hash = 'dedupe-erase-1'`,
        };
      });
      expect(slopChecks.prospects).toHaveLength(0);
      expect(slopChecks.tickets).toHaveLength(0);
      expect(slopChecks.suppressions).toEqual([{ reason: "deletion_requested", permanent: true }]);

      const [ev] = await sql<{ anchor_member_id: string | null; confirmed_network_anchors: number; status: string }[]>`
        select anchor_member_id, confirmed_network_anchors, status from platform.external_events where id = 'ev-erase-anchor-1'`;
      expect(ev).toEqual({ anchor_member_id: null, confirmed_network_anchors: 0, status: "cancelled_no_anchor" });

      const wi = await sql.begin(async tx => {
        await tx`select set_config('app.app_id', 'friends', true)`;
        return tx`select * from network.work_intros where opportunity_id = 'opp-wi-erase-1'`;
      });
      expect(wi).toHaveLength(0);
    } finally {
      await sql.close();
      await store.close();
    }
  }, 120_000);

  test("replayPrivacy deletes restored analytics.trajectory_deks and nulls person_id after erasure", async () => {
    const sourceUrl = await migratedDb("cutover_replay_src");
    const targetUrl = await migratedDb("cutover_replay_dst");
    pgUrls.push(sourceUrl, targetUrl);
    const sourceSql = new SQL({ url: sourceUrl, max: 1 });
    const targetSql = new SQL({ url: targetUrl, max: 1 });
    try {
      const personId = randomUUID();
      const memberId = `m_${randomUUID().slice(0, 8)}`;
      const traceId = `tr_${randomUUID()}`;

      await targetSql`insert into platform.people (id, phone_hash) values (${personId}::uuid, ${`h_${personId}`})`;
      await targetSql`insert into analytics.trajectory_deks (person_id, key_version, wrapped_dek)
        values (${personId}::uuid, 1, ${Buffer.from("restored-dek")})`;
      await targetSql`insert into analytics.trajectory_manifests
          (trace_id, app_id, city, kind, entity_type, entity_id, person_id, status, model, span_count, input_tokens, output_tokens, cost_micros, duration_ms, flags, storage_driver, object_key, byte_offset, byte_length, started_at)
        values
          (${traceId}, 'friends', 'nyc', 'llm', 'member', ${memberId}, ${personId}::uuid, 'ok', 'gpt-6-luna', 1, 80, 40, 200, 300, '{}', 'local', 'friends/2026-11-29/chunk.ndjson.zst', 0, 256, now())`;
      await targetSql`insert into platform.signup_attribution (app_id, member_id, person_id, is_adult_verified, utm_source, utm_campaign, entry_surface)
        values ('friends', ${memberId}, ${personId}::uuid, true, 'qr', 'restore_check', 'web')`;

      await sourceSql`insert into platform.people (id, phone_hash, deleted_at) values (${personId}::uuid, null, now())`;
      await sourceSql`insert into platform.erasure_ledger (person_id, erased_at) values (${personId}::uuid, now())`;

      const res = await replayPrivacy({ sourceUrl, targetUrl, queuedAt: new Date("2026-11-29T12:00:00Z") });
      expect(res.erasures).toBe(1);

      const deks = await targetSql`select * from analytics.trajectory_deks where person_id = ${personId}::uuid`;
      expect(deks).toHaveLength(0);

      const lateWriter = new PgTrajectoryKeyRing({ sql: targetSql, clock: new SimClock(1), masterKey: "a".repeat(40) });
      expect(await lateWriter.getOrCreateDek({ personId, dayKey: "2026-12-11" })).toBe("redacted");
      const [manifest] = await targetSql<{ trace_id: string; person_id: string | null }[]>`
        select trace_id, person_id::text from analytics.trajectory_manifests where trace_id = ${traceId}`;
      expect(manifest).toEqual({ trace_id: traceId, person_id: null });

      const [attr] = await targetSql<{ member_id: string; person_id: string | null }[]>`
        select member_id, person_id::text from platform.signup_attribution where app_id = 'friends' and member_id = ${memberId}`;
      expect(attr).toEqual({ member_id: memberId, person_id: null });
    } finally {
      await sourceSql.close();
      await targetSql.close();
    }
  }, 120_000);

  test("deleteAll with releaseHeldPhone scrubs person_boundary_signals and member_reliability, scopes work_intros under RLS, and 0123 enforces RLS on trajectory_deks and signup_attribution", async () => {
    const url = await migratedDb("cutover_recycled_and_rls");
    pgUrls.push(url);
    const store = new PgPeopleStore(url);
    const sql = new SQL({ url, max: 2 });
    try {
      const at = Date.UTC(2026, 10, 29, 12, 0, 0);
      const personId = randomUUID();
      const e164 = "+12125550188";
      const hash = "d".repeat(64);
      const memberId = "m_recycled_wi";
      await store.createPerson({ id: personId, e164, method: "otp_sms", at, lowestAge: 28, phoneHash: hash });
      await store.setPhoneHold(e164, "recycled_number", at);
      await store.putMembership({
        app: "peon",
        personId,
        memberId,
        state: "active",
        review: null,
        firstName: "Recycled",
        profile: {},
        joinedAt: at,
        leftAt: null,
      });
      await sql`insert into platform.person_boundary_signals (subject_person_id, subject_phone_hash, reporter_hash, app_id, kind, created_at)
        values (${personId}, ${hash}, ${"e".repeat(64)}, 'ntwrk', 'post_meet_block', ${at})`;
      await sql`insert into platform.member_reliability (person_id, phone_hash, strikes, updated_at)
        values (${personId}, ${hash}, 3, ${at})`;

      await sql`insert into network.members (app_id, id, name, home_city, age, person_id)
        values ('peon', ${memberId}, 'Recycled', 'nyc', 28, ${personId}::uuid), ('peon', 'm_peer_wi', 'Peer', 'nyc', 30, null)`;
      await sql`insert into network.opportunities (app_id, id, kind, category, city, objective, state, meeting_at)
        values ('peon', 'opp_wi_rls_1', 'intro', 'professional', 'nyc', 'Hire intro', 'SCHEDULED', ${new Date(at)})`;
      await sql`insert into network.participations (app_id, opportunity_id, member_id, role, status)
        values ('peon', 'opp_wi_rls_1', ${memberId}, 'participant', 'confirmed'), ('peon', 'opp_wi_rls_1', 'm_peer_wi', 'participant', 'confirmed')`;
      await sql`insert into network.work_intros (app_id, opportunity_id, channel, stage, updated_at)
        values ('peon', 'opp_wi_rls_1', 'warm_email', 'introduced', ${new Date(at)})`;

      const deletedAsService = await sql.begin(async tx => {
        await tx`set local role network_service`;
        await tx`select set_config('app.app_id', 'friends', true)`;
        const svcStore = new PgPeopleStore(tx as unknown as SQL);
        const ok = await svcStore.deleteAll(personId, e164, hash, at + 1000, true);
        const [restored] = await tx<{ app_id: string | null }[]>`select current_setting('app.app_id', true) as app_id`;
        return { ok, restored: restored?.app_id };
      });
      expect(deletedAsService).toEqual({ ok: true, restored: "friends" });

      expect(await sql`select id from platform.person_boundary_signals where subject_phone_hash = ${hash} or subject_person_id = ${personId}`).toEqual([]);
      expect(await sql`select person_id from platform.member_reliability where phone_hash = ${hash} or person_id = ${personId}`).toEqual([]);
      expect(await sql`select opportunity_id from network.work_intros where app_id = 'peon' and opportunity_id = 'opp_wi_rls_1'`).toEqual([]);

      const rlsFlags = await sql<{ fqname: string; enabled: boolean; forced: boolean }[]>`
        select n.nspname || '.' || c.relname as fqname,
               c.relrowsecurity as enabled,
               c.relforcerowsecurity as forced
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where (n.nspname = 'analytics' and c.relname = 'trajectory_deks')
           or (n.nspname = 'platform' and c.relname = 'signup_attribution')
        order by fqname
      `;
      expect(rlsFlags).toEqual([
        { fqname: "analytics.trajectory_deks", enabled: true, forced: true },
        { fqname: "platform.signup_attribution", enabled: true, forced: true },
      ]);

      const policies = await sql<{ schemaname: string; tablename: string; policyname: string; roles: string[] }[]>`
        select schemaname, tablename, policyname, roles
        from pg_policies
        where (schemaname = 'analytics' and tablename = 'trajectory_deks')
           or (schemaname = 'platform' and tablename = 'signup_attribution')
        order by schemaname, tablename, policyname
      `;
      for (const p of policies) {
        expect(p.roles.some(r => r.startsWith("network_observatory"))).toBe(false);
      }
      expect(policies.filter(p => p.tablename === "trajectory_deks").map(p => p.policyname).sort())
        .toEqual(["platform_all", "service_all"]);
      expect(policies.filter(p => p.tablename === "signup_attribution").map(p => p.policyname).sort())
        .toEqual(["platform_all", "service_all"]);
    } finally {
      await sql.close();
      await store.close();
    }
  }, 120_000);

  test.skipIf(!pgAvailable)("0124 scrubs other members' sourcing tickets for erased prospects, ignores fully-lifted global staff holds, and migrate(reset) drops analytics", async () => {
    const url = await migratedDb("cutover_0124");
    pgUrls.push(url);
    const sql = new SQL({ url, max: 2 });
    const store = new PgPeopleStore(sql);
    const at = Date.UTC(2026, 11, 20, 12, 0, 0);
    const hashKey = "cutover-0124-hash-key";
    const accounts = new Accounts(store, { hashKey, now: () => at, apps: id => APPS[id], sql });
    const e164 = "+12125550799";
    const personId = randomUUID();
    const phoneHash = accounts.phoneHash(e164);
    try {
      await store.createPerson({ id: personId, e164, method: "otp_sms", at, lowestAge: 29, phoneHash });

      // 1. A fully-lifted global staff hold (released across all apps) must not block hasActiveSafetyHoldOrQuarantine
      //    or write a false erasure_hold_carryover quarantine on deleteAll.
      await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at, released_apps)
        values (${personId}::uuid, null, ${randomUUID()}::uuid, ${new Date(at)}, array['ntwrk','slop','peon','friends']::text[])`;
      expect(await accounts.hasActiveSafetyHoldOrQuarantine(personId)).toBe(false);
      // Verify platform_service role can execute the updated column-level select too.
      const heldAsPlatformSvc = await sql.begin(async tx => {
        await tx`set local role platform_service`;
        const svcAccounts = new Accounts(new PgPeopleStore(tx as unknown as SQL), { hashKey, now: () => at, apps: id => APPS[id], sql: tx as unknown as SQL });
        return svcAccounts.hasActiveSafetyHoldOrQuarantine(personId);
      });
      expect(heldAsPlatformSvc).toBe(false);

      // 2. Another member's external_sourcing_ticket referencing this person's bound prospect (by prospect_id & dedupe_hash)
      //    must be scrubbed when deleteAll runs purge_bound_external_prospects.
      const dedupeHash = "d".repeat(64);
      await sql.begin(async tx => {
        await tx`select set_config('app.current_app', 'slop', true), set_config('app.app_id', 'slop', true)`;
        await tx`insert into platform.external_prospects
          (id, city, source_platform, assigned_persona_id, dedupe_hash, phone_hash, first_name, stated_age, gender, consent_state, expires_at)
          values ('pros-0124-1', 'nyc', 'hinge', 'nyc-f', ${dedupeHash}, ${phoneHash}, 'TestProspect', 29, 'woman', 'intro_single_only', ${new Date(at + 86_400_000)})`;
        await tx`insert into platform.external_sourcing_tickets
          (id, city, app_id, member_id, prospect_id, prospect_dedupe_hash, assigned_persona_id, state)
          values ('tkt-0124-other-member', 'nyc', 'slop', 'other-member-42', 'pros-0124-1', ${dedupeHash}, 'nyc-f', 'member_probed')`;
      });

      expect(await accounts.deleteAll({ e164, personId })).toBe(true);

      const survivingTickets = await sql.begin(async tx => {
        await tx`select set_config('app.current_app', 'slop', true), set_config('app.app_id', 'slop', true)`;
        return tx`select id from platform.external_sourcing_tickets where id = 'tkt-0124-other-member'`;
      });
      expect(survivingTickets).toEqual([]);
      const falseQuarantine = await sql`select person_id from platform.person_safety_quarantine where person_id = ${personId}`;
      expect(falseQuarantine).toEqual([]);

      await sql`insert into analytics.trajectory_deks (person_id, key_version, wrapped_dek)
        values (${randomUUID()}::uuid, 1, decode('deadbeef', 'hex'))`;
      await migrate(url, { reset: true });
      expect(await sql`select count(*)::int as n from analytics.trajectory_deks`).toEqual([{ n: 0 }]);
    } finally {
      await sql.close();
      await store.close();
    }
  }, 120_000);

  test.skipIf(!pgAvailable)("0127 deleteAll erases seed_invitation_attributions and tombstones marketing.humans", async () => {
    const url = await migratedDb("cutover_0127_erasure");
    pgUrls.push(url);
    const sql = new SQL({ url, max: 2 });
    const store = new PgPeopleStore(sql);
    const at = Date.UTC(2026, 11, 21, 12, 0, 0);
    const hashKey = "cutover-0127-hash-key";
    const accounts = new Accounts(store, { hashKey, now: () => at, apps: id => APPS[id], sql });
    const e164 = "+12125550811";
    const personId = randomUUID();
    const memberId = "m_0127_erasure";
    const phoneHash = accounts.phoneHash(e164);
    try {
      await store.createPerson({ id: personId, e164, method: "otp_sms", at, lowestAge: 31, phoneHash });
      await store.putMembership({
        app: "ntwrk",
        personId,
        memberId,
        state: "active",
        review: null,
        firstName: "SeedErase",
        profile: {},
        joinedAt: at,
        leftAt: null,
      });
      await sql`
        insert into network.members (app_id, id, person_id, name, home_city, account_status, age)
        values ('ntwrk', ${memberId}, ${personId}::uuid, 'SeedErase', 'nyc', 'active', 31)
        on conflict (app_id, id) do nothing
      `;
      const batchId = `sib_${"a".repeat(64)}`;
      const bodyHash = "b".repeat(64);
      await sql`
        insert into platform.seed_invitation_batches (app_id, id, issuer_id, body_hash, issued_at, expires_at)
        values ('ntwrk', ${batchId}, 'issuer-0127', ${bodyHash}, ${new Date(at)}, ${new Date(at + 7 * 86_400_000)})
      `;
      await sql`
        insert into platform.seed_invitation_attributions (app_id, member_id, batch_id, issuer_id, home_city, redeemed_at)
        values ('ntwrk', ${memberId}, ${batchId}, 'issuer-0127', 'nyc', ${new Date(at)})
      `;
      await sql`
        insert into marketing.humans (id, contact_key, display_name, role, source_channel, city, email, contact_email, phone_hash, handle, metadata)
        values ('hum-0127', 'ck-0127', 'Real Name PII', 'applicant', 'referral', 'nyc', 'pii@example.com', 'pii2@example.com', ${phoneHash}, '@piihandle', '{"note":"secret"}'::jsonb)
      `;

      expect(await accounts.deleteAll({ e164, personId })).toBe(true);

      const attrs = await sql`
        select member_id from platform.seed_invitation_attributions
        where app_id = 'ntwrk' and member_id = ${memberId}
      `;
      expect(attrs).toEqual([]);

      const [human] = await sql<{
        display_name: string;
        email: string | null;
        contact_email: string | null;
        handle: string | null;
        phone_hash: string | null;
        stopped: boolean;
        stop_reason: string | null;
        metadata: Record<string, unknown>;
      }[]>`
        select display_name, email, contact_email, handle, phone_hash, stopped, stop_reason, metadata
        from marketing.humans where id = 'hum-0127'
      `;
      expect(human).toEqual({
        display_name: "[erased]",
        email: null,
        contact_email: null,
        handle: null,
        phone_hash: phoneHash,
        stopped: true,
        stop_reason: "erasure_requested",
        metadata: {},
      });
    } finally {
      await sql.close();
      await store.close();
    }
  }, 120_000);
});
