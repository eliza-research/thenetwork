// The migrations and the database guards: the runner, the platform schema, composite keys across
// apps, row-level security per app, the synthetic-phone guard, and the upgrade of a database that
// has only the old schema files (as every dev database has today).
import { createHash } from "node:crypto";
import { publicAppId } from "../../core/src/types.ts";
import { fileAt } from "../../core/src/runtime/files.ts";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { lockDatabaseMigrations, SQL } from "../../core/src/runtime/postgres.ts";
import { checkMigrationFileNames, migrate, type Migration, migrations, withDevMigrationLock } from "../../db/migrate.ts";
import { PgPeopleStore } from "../src/pg-store.ts";
import { dropDb, emptyDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";

const T = 120_000;
const urls: string[] = [];
afterAll(async () => { for (const u of urls) await dropDb(u); });

const member = (sql: SQL, app: string, id: string) =>
  sql`insert into network.members (id, app_id, name, home_city, account_status) values (${id}, ${app}, ${id}, 'nyc', 'active')`;

async function installEarlierSchema(sql: SQL, earlier: readonly Migration[], oldChecksum?: string) {
  await sql`create table public.__migrations (id text primary key, checksum text not null,
    repeatable boolean not null default false, applied_at timestamptz not null default now())`;
  for (const m of earlier) {
    const text = await fileAt(m.file).text();
    await sql.unsafe(text);
    const checksum = oldChecksum ?? createHash("sha256").update(text).digest("hex");
    await sql`insert into public.__migrations (id, checksum, repeatable) values (${m.id}, ${checksum}, ${m.repeatable})`;
  }
}

describe.skipIf(!pgAvailable)("migrations (Postgres)", () => {
  test("an upgrade leaves the old reward ledger intact if it still holds records", async () => {
    const url = await emptyDb("retained_rewards");
    urls.push(url);
    const sql = new SQL({ url, max: 1 });
    const steps = migrations();
    const retirement = "0136_retire_member_rewards";
    const next = steps.findIndex(m => m.id === retirement);
    expect(next).toBeGreaterThan(0);
    try {
      await withDevMigrationLock(url, () => sql.begin(async tx => {
        await installEarlierSchema(tx, steps.slice(0, next));
        await tx`create table network.capital_events (app_id text, id text, event jsonb)`;
        await tx`insert into network.capital_events values ('friendship', 'test-entry', '{"fixture":true}')`;
      }));
      await expect(migrate(url, { lockTimeout: "5s" })).rejects.toThrow("network.capital_events");
      expect(await sql`select id from network.capital_events`).toEqual([{ id: "test-entry" }]);
      expect(await sql`select id from public.__migrations where id=${retirement}`).toEqual([]);
      await sql`delete from network.capital_events where id='test-entry' and app_id='friendship'`;
      expect((await migrate(url)).applied).toContain(retirement);
      expect((await migrate(url)).applied).toEqual([]);
    } finally { await sql.close(); }
  }, T);

  test("retiring the legacy service preserves outstanding opt-outs and existing suppressions", async () => {
    const url = await migratedDb("retire_queue");
    urls.push(url);
    const sql = new SQL({ url, max: 1 });
    try {
      await sql`create schema marketing`;
      await sql`create table marketing.pending_platform_stops (
        phone_hash text primary key, reason text not null, requested_at timestamptz not null
      )`;
      await sql`insert into platform.suppression values ('first', 'existing', '2026-01-01T00:00:00Z')`;
      await sql`insert into marketing.pending_platform_stops values
        ('first', 'operator_stop', '2026-02-01T00:00:00Z'), ('second', 'operator_stop', '2026-03-01T00:00:00Z')`;
      await sql`update public.__migrations set id = '0134_retire_marketing' where id = '0135_retire_marketing'`;
      expect((await migrate(url)).applied).toEqual(["0135_retire_marketing"]);
      expect(await sql`select phone_hash, reason, at from platform.suppression order by phone_hash`).toEqual([
        { phone_hash: "first", reason: "existing", at: new Date("2026-01-01T00:00:00Z") },
        { phone_hash: "second", reason: "operator_stop", at: new Date("2026-03-01T00:00:00Z") },
      ]);
      expect(await sql`select * from marketing.pending_platform_stops`).toEqual([]);
      expect(await sql`select platform.is_suppressed_phone_hash('second') as stopped`).toEqual([{ stopped: true }]);
    } finally { await sql.close(); }
  }, T);

  test("reset drops every schema the migrations create, including corp and oauth", async () => {
    const url = await migratedDb("reset_schemas"); urls.push(url);
    const sql = new SQL({ url, max: 1 });
    try {
      await sql`insert into corp.video_sessions (id, provider, city, app_id) values ('stale', 'daily', 'nyc', 'friends')`;
      await sql`insert into oauth.clients (id, redirect_uris, auth_method, app_id, surface, kind, created_at)
        values ('stale', '{}', 'none', 'ntwrk', 'full', 'dcr', now())`;
      const r = await migrate(url, { reset: true });
      expect(r.applied).toEqual(migrations().map(m => m.id));
      expect(await sql`select id from corp.video_sessions`).toEqual([]);
      expect(await sql`select id from oauth.clients`).toEqual([]);
    } finally { await sql.close(); }
  }, T);

  test("apply twice cleanly on a fresh database; the second run applies nothing", async () => {
    const url = await emptyDb("twice"); urls.push(url);
    const first = await migrate(url);
    // The list comes from the migrations folder (platform-M4): a new file needs no test change.
    expect(first.applied).toEqual(migrations().map(m => m.id));
    expect(first.applied).toContain("0134_concept_ids");
    expect(first.applied).toContain("0135_retire_marketing");
    expect(first.applied).toContain("0142_ntwrk_open_join");
    expect(first.applied).toContain("0143_neon_safe_app_scope_functions");
    const second = await migrate(url);
    expect(second.applied).toEqual([]);
    const sql = new SQL({ url, max: 1 });
    try {
      const apps = await sql`select id, join_mode, min_join_age, min_match_age from platform.apps order by id`;
      expect(apps.map((a: any) => `${a.id}:${a.join_mode}:${a.min_join_age}:${a.min_match_age}`)).toEqual(["career:open:13:18", "friendship:open:13:18", "love:open:13:18", "ntwrk:open:13:18"]);
      // Migration 0143: neither app-scoped helper keeps custom-GUC SET headers (blocked on Neon non-superuser owners),
      // and both restore the caller's app.current_app / app.app_id even when raising an exception.
      const configs = await sql<{ proname: string; proconfig: string[] | null }[]>`
        select proname, proconfig from pg_proc
        where oid in (
          'platform.is_suppressed_phone_hash(text)'::regprocedure,
          'platform.purge_bound_external_prospects(text,text,timestamptz)'::regprocedure
        ) order by proname`;
      expect(configs.map(c => c.proname)).toEqual(["is_suppressed_phone_hash", "purge_bound_external_prospects"]);
      for (const c of configs) {
        expect((c.proconfig ?? []).some(entry => /^app\./i.test(entry))).toBe(false);
      }
      await sql.begin(async tx => {
        await tx`select set_config('app.current_app', 'friendship', true), set_config('app.app_id', 'friendship', true)`;
        await tx`select platform.is_suppressed_phone_hash('not_suppressed')`;
        expect(await tx`select current_setting('app.current_app') as current_app, current_setting('app.app_id') as app_id`)
          .toEqual([{ current_app: "friendship", app_id: "friendship" }]);
        await tx.unsafe(`
          do $$
          begin
            perform platform.purge_bound_external_prospects(repeat('a', 64), 'invalid_reason', null);
            raise exception 'expected purge validation failure';
          exception when invalid_parameter_value then
            if current_setting('app.current_app') <> 'friendship' or current_setting('app.app_id') <> 'friendship' then
              raise exception 'caller app scope was not restored after error';
            end if;
          end $$;
        `);
        expect(await tx`select current_setting('app.current_app') as current_app, current_setting('app.app_id') as app_id`)
          .toEqual([{ current_app: "friendship", app_id: "friendship" }]);
      });
      // Migration 0011 + 0098: 4 apps x 5 launch cities; NYC rows keep matching_enabled = true, new city rows start false.
      const nets = await sql`select id, matching_enabled from platform.networks order by id`;
      expect(nets.map((n: any) => `${n.id}:${n.matching_enabled}`)).toEqual([
        "career:chicago:false", "career:la:false", "career:miami:false", "career:nyc:true", "career:sf:false",
        "friendship:chicago:false", "friendship:la:false", "friendship:miami:false", "friendship:nyc:true", "friendship:sf:false",
        "love:chicago:false", "love:la:false", "love:miami:false", "love:nyc:true", "love:sf:false",
        "ntwrk:chicago:false", "ntwrk:la:false", "ntwrk:miami:false", "ntwrk:nyc:true", "ntwrk:sf:false",
      ]);
      // A write with no app.app_id lands in the legacy app (ntwrk) until that setting is removed; then it fails.
      await sql`insert into network.members (id, name, home_city) values ('legacy', 'L', 'nyc')`;
      expect((await sql`select app_id from network.members where id = 'legacy'`)[0].app_id).toBe("ntwrk");
      await sql`delete from platform.settings where key = 'legacy_default_app'`;
      expect(await sql`insert into network.members (id, name, home_city) values ('noapp', 'N', 'nyc')`.then(() => "ok", e => String(e.message))).toContain("app.app_id is not set");
    } finally { await sql.close(); }
  }, T);

  test("an old database (schema files only, a legacy 'nyc' state) upgrades: rows backfilled to ntwrk, state id renamed", async () => {
    const url = await emptyDb("upgrade"); urls.push(url);
    const sql = new SQL({ url, max: 1 });
    try {
      await sql.unsafe(await fileAt(new URL("../../db/schema.sql", import.meta.url)).text());
      await sql.unsafe(await fileAt(new URL("../../network/db/network-state.sql", import.meta.url)).text());
      await sql`insert into network.members (id, name, home_city, age, joined_at) values ('a', 'A', 'nyc', 34, now()), ('b', 'B', 'nyc', null, now())`;
      // A legacy member texts from a phone; another from an Apple ID (not a phone: left as it is).
      await sql`insert into network.channel_identities (member_id, channel, address, is_primary) values ('a', 'imessage', '+12125550177', true), ('b', 'imessage', 'b@example.com', true)`;
      await sql`insert into network.edges (from_id, to_id, type) values ('a', 'b', 'knows')`;
      await sql`insert into network.network_state (id, version, state) values ('nyc', 1, '{}'::jsonb)`;
      const r = await migrate(url);
      expect(r.applied).toContain("0004_network_apps");
      expect((await sql`select distinct app_id from network.members`).map((x: any) => x.app_id)).toEqual(["ntwrk"]);
      expect((await sql`select app_id from network.edges`)[0].app_id).toBe("ntwrk");
      expect((await sql`select id, app_id from network.network_state`)[0]).toEqual({ id: "ntwrk:nyc", app_id: "ntwrk" });
      // Members from before the platform get a person, a phone and an ntwrk membership (export, stop and delete then work for them).
      const [pa] = await sql`select m.person_id, p.lowest_age, ph.e164, ms.state, ms.first_name from network.members m join platform.people p on p.id = m.person_id
        join platform.phone_identities ph on ph.person_id = p.id join platform.memberships ms on ms.member_id = m.id where m.id = 'a'`;
      expect(pa).toMatchObject({ lowest_age: 34, e164: "+12125550177", state: "active", first_name: "A" });
      expect((await sql`select person_id from network.members where id = 'b'`)[0].person_id).toBeNull();
    } finally { await sql.close(); }
  }, T);

  test("a database migrated before the rename keeps its rows: buddies reaches friendship through 0007 and 0134", async () => {
    const url = await emptyDb("rename"); urls.push(url);
    const all = migrations();
    const upTo = all.findIndex(m => m.id.startsWith("0007_"));
    const firstBrand = publicAppId("love"), secondBrand = publicAppId("career");
    const originalText = `I work in business. I want to meet friends through ${firstBrand}.date.`;
    // Apply 0001-0006 by hand, as a dev database had them before 0007.
    const sql = new SQL({ url, max: 1 });
    await withDevMigrationLock(url, async () => {
      try {
        await installEarlierSchema(sql, all.slice(0, upTo), "old");
        const [p] = await sql`insert into platform.people (id) values (gen_random_uuid()) returning id`;
        await sql`insert into platform.phone_identities (e164, person_id, verified_at, method) values ('+12125550161', ${p.id}, now(), 'otp_sms')`;
        await sql`insert into platform.memberships (app_id, person_id, member_id, state, first_name) values ('buddies', ${p.id}, 'buddies_m1', 'active', 'Bea')`;
        await sql`insert into platform.consent_events (e164, app_id, state, source, at) values ('+12125550161', 'buddies', 'opted_in', 'web_form', now())`;
        await sql`insert into platform.audit (app_id, actor, action) values ('buddies', 'staff@x', 'read')`;
        await sql.begin(async tx => {
          await tx`select set_config('app.app_id', 'buddies', true)`;
          await tx`insert into network.members (id, app_id, name, home_city, person_id) values ('buddies_m1', 'buddies', 'Bea', 'nyc', ${p.id})`;
          await tx`insert into network.facets (id, app_id, member_id, kind, value, privacy_scope, provenance) values ('f1', 'buddies', 'buddies_m1', 'interest', 'chess', 'matchable', 'said')`;
        });
        await sql`insert into network.network_state (id, version, state) values
          ('buddies:nyc', 1, '{}'::jsonb),
          (${`${firstBrand}:nyc`}, 1, ${{
            members: [{ id: `${firstBrand}_m1`, appTags: [{ tag: `${firstBrand}:zip:10001` }], bio: originalText }],
            asks: [{ reason: `${firstBrand}_widen` }],
          }}::jsonb)`;
        await sql`insert into platform.memberships (app_id, person_id, member_id, state, first_name)
          values (${firstBrand}, ${p.id}, ${`${firstBrand}_m1`}, 'paused', 'Bea'),
                 (${secondBrand}, ${p.id}, ${`${secondBrand}_m1`}, 'active', 'Bea')`;
        await sql`insert into platform.consent_events (e164, app_id, state, source, wording, at)
          values ('+12125550161', ${firstBrand}, 'opted_out', 'keyword:leave', ${originalText}, now())`;
        await sql`insert into network.staff_audit (actor, action, app_id) values ('staff@x', 'review', 'buddies')`;
      } finally { await sql.close(); }
    });
    const parallel = await Promise.all(["rename_parallel_a", "rename_parallel_b"].map(emptyDb));
    urls.push(...parallel);
    const [r, ...fresh] = await Promise.all([url, ...parallel].map(database => migrate(database)));
    expect(r.applied).toContain(all[upTo]!.id);
    expect(r.applied).toContain("0134_concept_ids");
    for (const result of fresh) expect(result.applied).toEqual(all.map(migration => migration.id));
    const db = new SQL({ url, max: 1 });
    try {
      const appIds = async (q: Promise<any[]>) => [...new Set((await q).map((x: any) => x.app_id))];
      expect(await db`select app_id, member_id from platform.memberships order by app_id`).toEqual([
        { app_id: "career", member_id: `${secondBrand}_m1` },
        { app_id: "friendship", member_id: "buddies_m1" },
        { app_id: "love", member_id: `${firstBrand}_m1` },
      ]);
      expect(await db`select domain, origin_brand, enabled from platform.member_domains order by domain`).toEqual([
        { domain: "career", origin_brand: "career", enabled: true },
        { domain: "friendship", origin_brand: "friendship", enabled: true },
        { domain: "love", origin_brand: "love", enabled: false },
      ]);
      expect(await db`select app_id, state, wording from platform.consent_events order by app_id`).toEqual([
        { app_id: "friendship", state: "opted_in", wording: null },
        { app_id: "love", state: "opted_out", wording: originalText },
      ]);
      expect(await appIds(db`select app_id from platform.audit`)).toEqual(["friendship"]);
      expect(await appIds(db`select app_id from network.members`)).toEqual(["friendship"]);
      expect(await appIds(db`select app_id from network.facets`)).toEqual(["friendship"]);
      expect(await appIds(db`select app_id from network.staff_audit`)).toEqual(["friendship"]);
      expect(await db`select id, app_id, state from network.network_state order by id`).toEqual([
        { id: "friendship:nyc", app_id: "friendship", state: {} },
        { id: "love:nyc", app_id: "love", state: {
          members: [{ id: `${firstBrand}_m1`, appTags: [{ tag: "love:zip:10001" }], bio: originalText }],
          asks: [{ reason: "love_widen" }],
        } },
      ]);
      expect((await db`select id from platform.apps order by id`).map((x: any) => x.id)).toEqual(["career", "friendship", "love", "ntwrk"]);
      expect((await db`select id from platform.networks where app_id = 'friendship' order by id`).map((x: any) => x.id)).toEqual([
        "friendship:chicago", "friendship:la", "friendship:miami", "friendship:nyc", "friendship:sf",
      ]);
      // Nothing in the catalog of this database still names buddies: roles' grants, policies, views.
      const left = await db`select 'policy ' || policyname as x from pg_policies where policyname like '%buddies%'
        union all select 'view ' || viewname from pg_views where viewname like '%buddies%'
        union all select 'grant ' || grantee || ' ' || table_name from information_schema.role_table_grants where grantee like '%buddies%'`;
      expect(left).toEqual([]);
      // The composite keys are back: a friendship facet still needs its friendship member.
      expect(await db`insert into network.facets (id, app_id, member_id, kind, value, privacy_scope, provenance) values ('f2', 'friendship', 'nobody', 'k', 'v', 'matchable', 'said')`.then(() => "ok", e => String(e.message))).toContain("foreign key");
    } finally { await db.close(); }
  }, T);

  test("0134 preserves a queued arrival notice and its recorded report across the app rename", async () => {
    const url = await emptyDb("rename_notice"); urls.push(url);
    const sql = new SQL({ url, max: 1 });
    const id = "group-late:friends:group%3A1:1000:1:friends_a:friends_b";
    const body = "The person you are meeting is running late.";
    const fingerprint = createHash("sha256").update(JSON.stringify([
      "+12125550282", body, [], "transactional", "friends", "friends_b", "group:1", "America/New_York",
    ])).digest("hex");
    const state = { opps: [{ id: "group:1", meetingAt: 1000, scheduleRevision: 1, lateArrivalReported: { friends_a: 1 } }] };
    try {
      const all = migrations();
      const rename = all.findIndex(m => m.id === "0134_concept_ids");
      expect(rename).toBeGreaterThan(0);
      await withDevMigrationLock(url, () => sql.begin(async tx => {
        await lockDatabaseMigrations(tx);
        await installEarlierSchema(tx, all.slice(0, rename));
        await member(tx, "friends", "friends_a");
        await member(tx, "friends", "friends_b");
        await tx`insert into network.network_state (id, version, state) values ('friends:nyc', 1, ${state}::jsonb)`;
        await tx`insert into network.messages (id, app_id, member_id, direction, type, opportunity_id, body, status, ts)
          values (${id}, 'friends', 'friends_b', 'outbound', 'relay', 'group:1', ${body}, 'queued', now())`;
        await tx`insert into platform.outbound (id, app_id, network_id, member_id, line, to_address, kind, body,
          opportunity_id, time_zone, fingerprint, status, next_attempt_at, created_at, updated_at)
          values (${id}, 'friends', 'friends:nyc', 'friends_b', '+12125550280', '+12125550282', 'transactional', ${body},
            'group:1', 'America/New_York', ${fingerprint}, 'retry_scheduled', now(), now(), now())`;
      }));
      expect((await migrate(url)).applied).toContain("0134_concept_ids");
      expect(await sql`select id, app_id, state from network.network_state`).toEqual([
        { id: "friendship:nyc", app_id: "friendship", state },
      ]);
      const binding = { id, app_id: "friendship", member_id: "friends_b", opportunity_id: "group:1", body };
      expect(await sql`select id, app_id, member_id, opportunity_id, body, type, status from network.messages`).toEqual([
        { ...binding, type: "relay", status: "queued" },
      ]);
      expect(await sql`select id, app_id, member_id, opportunity_id, body, network_id, fingerprint, status from platform.outbound`).toEqual([
        { ...binding, network_id: "friendship:nyc", fingerprint, status: "retry_scheduled" },
      ]);
    } finally { await sql.close(); }
  }, T);

  describe("guards", () => {
    let sql: SQL;
    let dbUrl = "";
    beforeAll(async () => {
      dbUrl = await migratedDb("guards"); urls.push(dbUrl);
      sql = new SQL({ url: dbUrl, max: 2 });
      await member(sql, "ntwrk", "n1"); await member(sql, "ntwrk", "n2");
      await member(sql, "love", "s1"); await member(sql, "career", "p1");
    }, T);
    afterAll(async () => { await sql?.close(); });

    test("a composite foreign key refuses an edge, a facet or a participation across apps", async () => {
      const err = (q: Promise<unknown>) => q.then(() => "ok", e => String(e.message));
      expect(await err(sql`insert into network.edges (app_id, from_id, to_id, type) values ('love', 's1', 'p1', 'knows')`)).toContain("foreign key");
      expect(await err(sql`insert into network.edges (app_id, from_id, to_id, type) values ('ntwrk', 'n1', 's1', 'knows')`)).toContain("foreign key");
      expect(await err(sql`insert into network.facets (id, app_id, member_id, kind, value, privacy_scope, provenance) values ('f1', 'career', 's1', 'k', 'v', 'matchable', 'said')`)).toContain("foreign key");
      await sql`insert into network.opportunities (id, app_id, kind, state, city, objective) values ('o1', 'ntwrk', 'intro', 'proposed', 'nyc', 'x')`;
      expect(await err(sql`insert into network.participations (app_id, opportunity_id, member_id, status) values ('ntwrk', 'o1', 's1', 'pending')`)).toContain("foreign key");
      expect(await err(sql`insert into network.edges (app_id, from_id, to_id, type) values ('ntwrk', 'n1', 'n2', 'knows')`)).toBe("ok");
    });

    test("row-level security: each app's console role reads its own rows only; the service role writes only its app", async () => {
      const as = (role: string, q: (tx: SQL) => Promise<any>, app?: string) => sql.begin(async tx => {
        await tx.unsafe(`set local role ${role}`);
        if (app) await tx.unsafe(`set local app.app_id = '${app}'`);
        return q(tx);
      });
      const ids = (rows: any[]) => rows.map(r => r.id).sort();
      expect(ids(await as("network_observatory_love", tx => tx`select id from network.members`))).toEqual(["s1"]);
      expect(ids(await as("network_observatory_career", tx => tx`select id from network.members`))).toEqual(["p1"]);
      // The original console role keeps reading The Network (ntwrk), as the observatory tests expect.
      expect(ids(await as("network_observatory", tx => tx`select id from network.members`))).toEqual(["n1", "n2"]);
      expect(await as("network_observatory_love", tx => tx`select count(*)::int as n from network.edges where app_id = 'ntwrk'`)).toEqual([{ n: 0 }]);
      // No console role reads phones.
      expect(await as("network_observatory_love", tx => tx`select 1 from platform.phone_identities`).then(() => "ok", e => String(e.message))).toContain("permission denied");
      // The service role in a love unit of work: sees love only, cannot write ntwrk rows.
      expect(ids(await as("network_service", tx => tx`select id from network.members`, "love"))).toEqual(["s1"]);
      expect(await as("network_service", tx => tx`insert into network.members (id, app_id, name, home_city) values ('x', 'ntwrk', 'X', 'nyc')`, "love").then(() => "ok", e => String(e.message))).toContain("row-level security");
      expect(await as("network_service", tx => tx`insert into network.members (id, name, home_city) values ('s2', 'S', 'nyc') returning app_id`, "love")).toEqual([{ app_id: "love" }]);
    });

    test("platform-7 catalog: a console role selects only row-level-security tables, its own app's views and a fixed list; never network_state_console", async () => {
      const rows = await sql`
        select r.rolname as role, n.nspname || '.' || c.relname as rel, c.relkind as kind, c.relrowsecurity as rls
        from pg_roles r cross join pg_class c join pg_namespace n on n.oid = c.relnamespace
        where r.rolname like 'network\\_observatory%' and n.nspname in ('network', 'platform') and c.relkind in ('r', 'v', 'm', 'p', 'f')
          and has_table_privilege(r.oid, c.oid, 'select')
        order by 1, 2`;
      const apps = (await sql`select id from platform.apps order by id`).map((r: any) => r.id as string);
      expect(apps.length).toBeGreaterThanOrEqual(4);
      // Readable without row-level security, on purpose: app configuration, each app's own views (they
      // filter by app), the public event catalog used in snapshots, and scoped ops, audit and safety tables.
      const catalog = ["network.public_events", "network.public_event_imports"];
      const personAgeView = "platform.observatory_person_ages";
      const allowed = (role: string, rel: string): boolean => {
        if (["platform.apps", "platform.cities", "platform.networks", "platform.venues"].includes(rel)) return true;
        const app = role === "network_observatory" ? "ntwrk" : role.slice("network_observatory_".length);
        if (apps.includes(app) && [
          `network.network_state_console_${app}`, `network.outbound_evidence_${app}`, `network.booking_receipts_${app}`,
          `platform.person_blocks_${app}`, `platform.matching_ages_${app}`, `platform.teen_pair_avoid_members_${app}`,
        ].includes(rel)) return true;
        if (catalog.includes(rel)) return apps.includes(app) || role === "network_observatory_cross_app";
        if (role === "network_observatory") return ["network.staff_audit", "platform.staff_roles", "network.ops_alerts", "network.ops_alert_posts"].includes(rel);
        if (role === "network_observatory_audit") return rel === "network.staff_audit";
        if (role === "network_observatory_cross_app") return [
          "network.network_state_console_cross_app", "platform.memberships", "platform.people", "platform.person_blocks", personAgeView,
        ].includes(rel);
        return false;
      };
      const open = rows.filter((r: any) => !(r.kind === "r" && r.rls) && !allowed(r.role, r.rel)).map((r: any) => `${r.role} ${r.rel}`);
      expect(open).toEqual([]);
      const personAgeColumns = await sql`
        select attname as name, format_type(atttypid, atttypmod) as type from pg_attribute
        where attrelid = ${personAgeView}::regclass and attnum > 0 and not attisdropped order by attnum`;
      expect(personAgeColumns).toEqual([{ name: "person_id", type: "uuid" }, { name: "age", type: "integer" }]);
      const personAgeReaders = await sql`
        select r.rolname as role, n.nspname || '.' || c.relname as relation
        from pg_roles r cross join pg_class c join pg_namespace n on n.oid = c.relnamespace
        where (r.rolname like 'network\\_%' or r.rolname = 'platform_service') and n.nspname = 'platform'
          and c.relname in ('observatory_person_ages', 'signup_eligibility')
          and has_any_column_privilege(r.oid, c.oid, 'select')
        order by 1, 2`;
      expect(personAgeReaders).toEqual([
        { role: "network_observatory_cross_app", relation: personAgeView },
        { role: "network_service", relation: "platform.signup_eligibility" },
        { role: "platform_service", relation: "platform.signup_eligibility" },
      ]);
      const evidenceViews = ["outbound_evidence", "booking_receipts"];
      for (const view of evidenceViews) {
        const readers = rows.filter(r => r.rel.startsWith(`network.${view}_`)).map(r => `${r.role} ${r.rel}`);
        expect(readers.sort()).toEqual([
          `network_observatory network.${view}_ntwrk`,
          ...apps.map(app => `network_observatory_${app} network.${view}_${app}`),
        ].sort());
      }
      const catalogWriters = await sql`
        select r.rolname as role, c.relname as relation
        from pg_roles r cross join pg_class c join pg_namespace n on n.oid = c.relnamespace
        where r.rolname like 'network\\_observatory%' and n.nspname = 'network'
          and (c.relname in ('public_events', 'public_event_imports') or c.relname in ${sql(evidenceViews.flatMap(view => apps.map(app => `${view}_${app}`)))})
          and has_table_privilege(r.oid, c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE')`;
      expect(catalogWriters).toEqual([]);

      // Explicit grants/RLS check on non-RLS service-only network.* tables:
      // zero public privileges, zero network_observatory* write privileges, and zero cross-app SELECT leaks.
      const nonRlsServiceTables = ["ops_alerts", "ops_alert_posts", "public_events", "public_event_imports", "network_state"];
      const publicGrants = await sql`
        select c.relname as relation
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'network' and c.relname in ${sql(nonRlsServiceTables)}
          and has_table_privilege('public', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')`;
      expect(publicGrants).toEqual([]);
      const observatoryNonRlsWrites = await sql`
        select r.rolname as role, c.relname as relation
        from pg_roles r cross join pg_class c join pg_namespace n on n.oid = c.relnamespace
        where r.rolname like 'network\\_observatory%' and n.nspname = 'network'
          and c.relname in ${sql(nonRlsServiceTables)}
          and has_table_privilege(r.oid, c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE')`;
      expect(observatoryNonRlsWrites).toEqual([]);
      const observatoryNonRlsSelects = await sql`
        select r.rolname as role, c.relname as relation
        from pg_roles r cross join pg_class c join pg_namespace n on n.oid = c.relnamespace
        where r.rolname like 'network\\_observatory%' and n.nspname = 'network'
          and c.relname in ('ops_alerts', 'ops_alert_posts', 'network_state')
          and has_table_privilege(r.oid, c.oid, 'SELECT')
        order by 1, 2`;
      expect(observatoryNonRlsSelects).toEqual([
        { role: "network_observatory", relation: "ops_alert_posts" },
        { role: "network_observatory", relation: "ops_alerts" },
      ]);
      expect(rows.filter((r: any) => r.rel === "network.network_state_console" || r.rel === "network.network_state")).toEqual([]);
      // No console role gets around row-level security.
      expect((await sql`select rolname from pg_roles where rolname like 'network\\_observatory%' and (rolsuper or rolbypassrls)`).map((r: any) => r.rolname)).toEqual([]);
      // Each app's view shows that app's state only (one stored state per app here).
      for (const app of apps) await sql`insert into network.network_state (id, version, state) values (${`${app}:catalog`}, 1, '{}'::jsonb) on conflict (id) do nothing`;
      for (const app of apps) {
        const seen = await sql.begin(async tx => {
          await tx.unsafe(`set local role network_observatory_${app}`);
          return tx.unsafe(`select id from network.network_state_console_${app} order by id`);
        });
        const mine = (await sql`select id from network.network_state where app_id = ${app} order by id`).map((r: any) => r.id);
        expect([app, seen.map((r: any) => r.id)]).toEqual([app, mine]);
        expect(mine).toContain(`${app}:catalog`);
      }
      // Regression (#1): network_observatory_analytics_<app> roles can read only the 4 allowlisted
      // analytics.* tables (app-scoped via RLS) and have zero access to network.*, platform.*, or trajectory_deks.
      for (const app of apps) {
        const analyticsRole = `network_observatory_analytics_${app}`;
        const canSelectAnalytics = await sql.begin(async tx => {
          await tx.unsafe(`set local role ${analyticsRole}`);
          await tx`select count(*)::int as n from analytics.funnel_daily`;
          await tx`select count(*)::int as n from analytics.outreach_hourly`;
          await tx`select count(*)::int as n from analytics.site_events`;
          await tx`select count(*)::int as n from analytics.trajectory_manifests`;
          return "ok";
        });
        expect([app, canSelectAnalytics]).toEqual([app, "ok"]);
        for (const forbidden of ["network.members", "network.messages", "platform.people", "analytics.trajectory_deks"]) {
          const denied = await sql.begin(async tx => {
            await tx.unsafe(`set local role ${analyticsRole}`);
            return tx.unsafe(`select 1 from ${forbidden} limit 1`);
          }).then(() => "ok", e => String(e.message));
          expect([app, forbidden, denied]).toEqual([app, forbidden, expect.stringContaining("permission denied")]);
        }
      }
    });

    test("in production the synthetic 555-01xx numbers are refused", async () => {
      const add = (e164: string) => sql.begin(async tx => {
        const [p] = await tx`insert into platform.people (id) values (gen_random_uuid()) returning id`;
        await tx`insert into platform.phone_identities (e164, person_id, verified_at, method) values (${e164}, ${p.id}, now(), 'staff')`;
      }).then(() => "ok", e => String(e.message));
      expect(await add("+12125550101")).toBe("ok");
      await sql`update platform.settings set value = 'production' where key = 'environment'`;
      try {
        expect(await add("+12125550102")).toContain("synthetic phone");
        expect(await add("+12125551234")).toBe("ok");
      } finally {
        await sql`update platform.settings set value = 'dev' where key = 'environment'`;
      }
    });

    test("PLAT-11 channel identities are per app: one phone in two apps, and the service role sees its app's phones only", async () => {
      await sql`insert into network.channel_identities (app_id, member_id, channel, address) values ('ntwrk', 'n1', 'sms', '+12125550171'), ('love', 's1', 'sms', '+12125550171')`;
      const seen = await sql.begin(async tx => {
        await tx`set local role network_service`;
        await tx`select set_config('app.app_id', 'love', true)`;
        return tx`select app_id, member_id from network.channel_identities`;
      });
      expect(seen.map((r: any) => `${r.app_id}:${r.member_id}`)).toEqual(["love:s1"]);
      expect(await sql`insert into network.channel_identities (app_id, member_id, channel, address) values ('love', 'n1', 'sms', '+12125550172')`.then(() => "ok", e => String(e.message))).toContain("foreign key");
    });

    test("PLAT-22 platform_service may not change apps, networks, lines, settings or staff roles, nor edit a consent event", async () => {
      const as = (q: (tx: SQL) => Promise<unknown>) => sql.begin(async tx => { await tx`set local role platform_service`; await q(tx); }).then(() => "ok", e => String(e.message));
      expect(await as(tx => tx`update platform.apps set min_join_age = 18`)).toContain("permission denied");
      expect(await as(tx => tx`insert into platform.staff_roles (email, role, granted_by) values ('x@y', 'admin', 'me')`)).toContain("permission denied");
      expect(await as(tx => tx`update platform.settings set value = 'dev'`)).toContain("permission denied");
      expect(await as(tx => tx`delete from platform.networks`)).toContain("permission denied");
      expect(await as(tx => tx`insert into platform.app_lines (line_e164, app_id, provider, env) values ('+12125550173', 'love', 'blooio', 'dev')`)).toContain("permission denied");
      await sql`insert into platform.consent_events (e164, app_id, state, source, at) values ('+12125550174', 'love', 'opted_out', 'keyword:stop', now())`;
      expect(await as(tx => tx`update platform.consent_events set state = 'opted_in' where e164 = '+12125550174'`)).toContain("permission denied");
      expect(await as(tx => tx`insert into platform.consent_events (e164, app_id, state, source, at) values ('+12125550174', 'love', 'opted_in', 'web_form', now())`)).toBe("ok");
      // A retried message writes one event (the ref is unique per phone).
      await sql`insert into platform.consent_events (e164, app_id, state, source, ref, at) values ('+12125550175', null, 'opted_out', 'keyword:stop', 'in:1', now())`;
      expect(await sql`insert into platform.consent_events (e164, app_id, state, source, ref, at) values ('+12125550175', null, 'opted_out', 'keyword:stop', 'in:1', now())`.then(() => "ok", e => String(e.message))).toContain("duplicate");
      // The service role is the platform's text channel too: it inherits platform_service.
      expect(await sql.begin(async tx => { await tx`set local role network_service`; return tx`select count(*)::int as n from platform.phone_identities`; }).then(() => "ok", e => String(e.message))).toBe("ok");
    });

    test("birth readings, teen pool safety tables, and private age projection grants", async () => {
      const columns = async (table: string) => (await sql`select column_name from information_schema.columns
        where table_schema = 'platform' and table_name = ${table} order by ordinal_position`).map((r: any) => r.column_name as string);
      expect(await columns("people")).toEqual(expect.arrayContaining(["birth_date", "birth_lower", "birth_upper", "birth_youngest", "birth_first_exact"]));
      expect(await columns("age_floor")).toEqual(expect.arrayContaining(["birth_lower", "birth_upper", "birth_youngest"]));
      expect(await columns("pending_texts")).toContain("birth_date");
      expect((await sql`select to_regclass('platform.teen_age_confirmations') as t`)[0].t).toBeNull();
      expect(await columns("teen_pool_bars")).toEqual(["phone_hash", "reason", "at"]);
      expect(await columns("teen_pool_holds")).toEqual(["phone_hash", "app_id", "at"]);
      expect(await columns("age_check_carryovers")).toEqual(["person_id", "app_id"]);
      expect(await columns("teen_pair_avoid")).toEqual(["phone_hash_a", "phone_hash_b", "at", "origin_opportunity_id"]);
      const pairViewColumns = ["app_id", "from_id", "to_id", "at"];
      expect(await columns("teen_pair_avoid_members")).toEqual([...pairViewColumns, "origin_opportunity_id"]);
      const checks = ["age_check_failed", "age_check_passed"];
      const internalAgeFacts = ["birth_date", "birth_lower", "birth_upper", "birth_youngest", "floor_birth_lower", "floor_birth_upper",
        "floor_birth_youngest", "teen_pool_barred", "teen_pool_held", "signup_minor_cap", "signup_age_observed", ...checks];
      const consoleAgeFacts = ["teen_pool_barred", "teen_pool_held", "signup_minor_cap", "signup_age_observed", "birth_exact", "age_conflict"];
      const privateBirthCols = ["birth_date", "birth_lower", "birth_upper", "birth_youngest", "floor_birth_lower", "floor_birth_upper", "floor_birth_youngest"];
      const apps = (await sql`select id from platform.apps order by id`).map((r: any) => r.id as string);
      const serviceCols = await columns("matching_ages");
      expect(serviceCols.slice(0, 8)).toEqual(["app_id", "member_id", "age", "banned", "staff_held", "report_held", "minor_signal_at", "birth_date"]);
      expect(serviceCols.slice(-internalAgeFacts.length)).toEqual(internalAgeFacts);
      expect(serviceCols.includes("teen_confirmed_birth")).toBe(false);
      for (const view of apps.map(app => `matching_ages_${app}`)) {
        const cols = await columns(view);
        expect([view, cols.slice(0, 7)]).toEqual([view, ["app_id", "member_id", "age", "banned", "staff_held", "report_held", "minor_signal_at"]]);
        const facts = view === "matching_ages_friendship" || view === "matching_ages_ntwrk" ? [...consoleAgeFacts, ...checks] : consoleAgeFacts;
        expect([view, cols.slice(-facts.length)]).toEqual([view, facts]);
        for (const col of [...privateBirthCols, "teen_confirmed_birth"]) expect([view, col, cols.includes(col)]).toEqual([view, col, false]);
      }
      for (const app of apps) expect(await columns(`teen_pair_avoid_members_${app}`)).toEqual(pairViewColumns);
      const can = async (role: string, table: string, privilege: string) =>
        (await sql`select has_table_privilege(${role}, ${`platform.${table}`}, ${privilege}) as ok`)[0].ok as boolean;
      for (const privilege of ["select", "insert", "update", "delete"]) expect(["teen_pool_bars", privilege, await can("network_service", "teen_pool_bars", privilege)]).toEqual(["teen_pool_bars", privilege, true]);
      for (const table of ["teen_pool_holds", "teen_pair_avoid"]) {
        for (const privilege of ["select", "insert", "delete"]) expect([table, privilege, await can("network_service", table, privilege)]).toEqual([table, privilege, true]);
        for (const privilege of ["select", "delete"]) expect([table, privilege, await can("platform_service", table, privilege)]).toEqual([table, privilege, true]);
        expect([table, await can("platform_service", table, "update")]).toEqual([table, false]);
      }
      expect([await can("platform_service", "teen_pair_avoid", "insert"), await can("platform_service", "teen_pool_holds", "insert")]).toEqual([true, false]);
      for (const column of ["phone_hash_a", "phone_hash_b", "at", "origin_opportunity_id"]) {
        const [row] = await sql`select has_column_privilege('platform_service', 'platform.teen_pair_avoid', ${column}, 'update') as ok`;
        expect([column, row.ok]).toEqual([column, column === "origin_opportunity_id"]);
      }
      for (const table of ["teen_pool_bars", "teen_pool_holds", "teen_pair_avoid", "age_check_carryovers"]) {
        expect([table, await can("public", table, "select")]).toEqual([table, false]);
        for (const app of apps) expect([table, app, await can(`network_observatory_${app}`, table, "select")]).toEqual([table, app, false]);
      }
      expect([await can("platform_service", "teen_pool_bars", "insert"), await can("platform_service", "teen_pool_bars", "delete")]).toEqual([true, false]);
      expect(await can("platform_service", "person_minor_signals", "delete")).toBe(false);
      for (const role of ["public", "network_observatory", "network_observatory_cross_app", ...apps.map(app => `network_observatory_${app}`)]) {
        expect([role, await can(role, "signup_eligibility", "select")]).toEqual([role, false]);
      }
      expect(await columns("age_floor")).toContain("birth_first_exact");
      const readAs = (role: string, query: string) =>
        sql.begin(async tx => { await tx.unsafe(`set local role ${role}`); return tx.unsafe(query); }).then(() => "ok", e => String(e.message));
      const pairOrigin = "select origin_opportunity_id from platform.teen_pair_avoid_members limit 0";
      expect(await readAs("network_service", pairOrigin)).toBe("ok");
      expect(await readAs("network_observatory_friendship", pairOrigin)).toContain("permission denied");
      for (const column of ["birth_date", "birth_lower", "birth_upper", "birth_youngest", "birth_first_exact"]) {
        expect([column, await readAs("network_observatory_cross_app", `select ${column} from platform.people limit 1`)]).toEqual([column, expect.stringContaining("permission denied")]);
      }
      expect(await readAs("network_observatory_cross_app", "select * from platform.people limit 1")).toContain("permission denied");
      expect(await readAs("network_observatory_cross_app", "select id, lowest_age, created_at, deleted_at from platform.people limit 1")).toBe("ok");
      const err = (q: Promise<unknown>) => q.then(() => "ok", e => String(e.message));
      const [p] = await sql`insert into platform.people (id) values (gen_random_uuid()) returning id`;
      expect(await err(sql`update platform.people set birth_date = 18991231, birth_lower = 18991230, birth_upper = 18991231, birth_youngest = 18991231 where id = ${p.id}`)).toContain("check");
      expect(await err(sql`update platform.people set birth_upper = 20100315 where id = ${p.id}`)).toContain("check");
      expect(await err(sql`update platform.people set birth_date = 20100315 where id = ${p.id}`)).toContain("check");
      expect(await err(sql`insert into platform.teen_pool_bars (phone_hash, reason, at) values ('h', 'because', now())`)).toContain("check");
      expect(await err(sql`update platform.people set birth_date = 20100315, birth_lower = 20100314, birth_upper = 20100315, birth_youngest = 20100315 where id = ${p.id}`)).toBe("ok");
    });

    test("0083: photo offers, drafts, page links and receive preferences; the photo wire columns and the choice list are gone", async () => {
      const columns = async (table: string) => (await sql`select column_name from information_schema.columns
        where table_schema = 'platform' and table_name = ${table} order by ordinal_position`).map((r: any) => r.column_name as string);
      expect(await columns("photo_relay_offers")).toEqual([]);
      expect(await columns("outbound")).not.toContain("approved_photos");
      const items = await columns("photo_relay_items");
      for (const gone of ["action_id", "delivery_intent", "delivery_expires_at"]) expect([gone, items.includes(gone)]).toEqual([gone, false]);
      expect(items).toContain("offer_id");
      expect(await columns("photos")).toEqual(expect.arrayContaining(["label", "batch_id"]));
      const apps = (await sql`select id from platform.apps order by id`).map((r: any) => r.id as string);
      const can = async (role: string, table: string, privilege: string) =>
        (await sql`select has_table_privilege(${role}, ${`platform.${table}`}, ${privilege}) as ok`)[0].ok as boolean;
      for (const table of ["photo_relay_drafts", "photo_offers", "photo_page_links", "photo_receive_prefs"]) {
        for (const privilege of ["select", "insert", "update", "delete"]) expect([table, privilege, await can("platform_service", table, privilege)]).toEqual([table, privilege, true]);
        expect([table, await can("platform_service", table, "truncate")]).toEqual([table, false]);
        expect([table, await can("public", table, "select")]).toEqual([table, false]);
        for (const app of apps) expect([table, app, await can(`network_observatory_${app}`, table, "select")]).toEqual([table, app, false]);
      }
      const err = (q: Promise<unknown>) => q.then(() => "ok", e => String(e.message));
      const [p] = await sql`insert into platform.people (id) values (gen_random_uuid()) returning id`;
      const photo = (id: string, label: string | null) => sql`insert into platform.photos (id, person_id, app_id, storage_key, content_type, bytes, sha256, consent_version, created_at, stored_at, label)
        values (${id}, ${p.id}, 'love', ${id.slice(3).padEnd(48, "0")}, 'image/jpeg', 10, ${"a".repeat(64)}, 'v', now(), now(), ${label})`;
      expect(await err(photo(`ph_${"1".repeat(24)}`, "Beach"))).toContain("check");
      expect(await err(photo(`ph_${"2".repeat(24)}`, "beach day"))).toBe("ok");
      expect(await err(photo(`ph_${"3".repeat(24)}`, "beach day"))).toContain("duplicate");
      expect(await err(sql`insert into platform.photo_page_links (id, person_id, app_id, purpose, issued_at, expires_at)
        values (${"b".repeat(64)}, ${p.id}, 'love', 'view', now(), now() + interval '1 hour')`)).toContain("check");
    });

    test("0085: relay items wait for the automatic check, view links have no expiry, and the view window is gone", async () => {
      const columns = async (table: string) => (await sql`select column_name from information_schema.columns
        where table_schema = 'platform' and table_name = ${table} order by ordinal_position`).map((r: any) => r.column_name as string);
      const offers = await columns("photo_offers");
      for (const gone of ["ready_by", "view_until"]) expect([gone, offers.includes(gone)]).toEqual([gone, false]);
      expect(offers).toContain("taken_back_ids");
      expect(await columns("photo_relay_items")).toEqual(expect.arrayContaining(["screen_attempts", "screen_at"]));
      const definition = async (name: string) => String((await sql`select pg_get_constraintdef(c.oid) as def from pg_constraint c join pg_namespace n on n.oid = c.connamespace
        where n.nspname = 'platform' and c.conname = ${name}`)[0]?.def ?? "");
      const phases = await definition("photo_offers_phase_check");
      expect(phases).toContain("ready");
      expect(phases).not.toMatch(/'(viewing|closed)'/);
      expect(await definition("photo_relay_items_state_check")).toContain("screening");
      expect(await definition("photo_relay_items_screen_at")).toContain("screen_at IS NOT NULL");
      expect(await definition("photo_page_links_view_open")).toContain("expires_at IS NULL");
      const err = (q: Promise<unknown>) => q.then(() => "ok", e => String(e.message));
      const [p] = await sql`insert into platform.people (id) values (gen_random_uuid()) returning id`;
      expect(await err(sql`insert into platform.photo_page_links (id, person_id, app_id, purpose, issued_at, expires_at)
        values (${"c".repeat(64)}, ${p.id}, 'love', 'mine', now(), null)`)).toContain("check");
      expect(await err(sql`insert into platform.photo_page_links (id, person_id, app_id, purpose, issued_at, expires_at)
        values (${"d".repeat(64)}, ${p.id}, 'love', 'mine', now(), now() + interval '15 minutes')`)).toBe("ok");
    });

    test("0088: a ready offer does not hold its pair, and a block, a ban, a hold, a report hold or erasure records an end fact on the open offers of that person only", async () => {
      const err = (q: Promise<unknown>) => q.then(() => "ok", e => String(e.message));
      const person = async () => (await sql`insert into platform.people (id) values (gen_random_uuid()) returning id`)[0].id as string;
      let n = 0;
      const offer = async (from: string, to: string, phase: string, app = "love") => {
        const id = `pof_${crypto.randomUUID().replaceAll("-", "")}`;
        n++;
        await sql`insert into platform.photo_offers (id, request_key, app_id, thread_id, sender_person_id, recipient_person_id, sender_member_id, recipient_member_id,
            photo_ids, photo_sha256, photo_count, consent_id, consented_at, policy_version, phase, answer_by, created_at, changed_at, checked_at)
          values (${id}, ${`rk0088_${id}`}, ${app}, 'thread_0088', ${from}::uuid, ${to}::uuid, ${`m0088_${n}_a`}, ${`m0088_${n}_b`},
            ${[`ph_${"a".repeat(24)}`]}::text[], ${["a".repeat(64)]}::text[], 1, ${`pcn0088_${id}`}, now(), 'v', ${phase}, now() + interval '1 day', now(), now(), now())`;
        return id;
      };
      const ended = async (ids: string[]) => {
        const rows = await sql<{ id: string; party_ended: boolean }[]>`select id, party_ended from platform.photo_offers where id = any(${ids}::text[])`;
        return ids.map(id => rows.find(r => r.id === id)!.party_ended);
      };

      const a = await person(), b = await person(), c = await person();
      const ready1 = await offer(a, b, "ready"), ready2 = await offer(a, b, "ready");
      const asking = await offer(a, b, "asking");
      expect(await err(offer(a, b, "reviewing"))).toContain("photo_offers_one_open");
      const declined = await offer(a, b, "declined");
      const other = await offer(a, c, "ready");
      const back = await offer(b, a, "ready");
      await sql`insert into platform.person_blocks (from_person, to_person, origin_app, at) values (${b}::uuid, ${a}::uuid, 'love', now())`;
      expect(await ended([ready1, ready2, asking, declined, other, back])).toEqual([true, true, true, false, false, true]);

      const banned = await person(), friend = await person();
      const toBanned = await offer(friend, banned, "ready"), fromFriend = await offer(friend, c, "asking");
      await sql`insert into platform.bans (id, scope, person_id, reason, banned_by) values (${`ban0088_${banned}`}, 'person', ${banned}::uuid, 'fixture', 'staff_fixture')`;
      expect(await ended([toBanned, fromFriend])).toEqual([true, false]);

      const held = await person(), peer = await person();
      const loveOffer = await offer(held, peer, "ready", "love"), friendshipOffer = await offer(peer, held, "ready", "friendship");
      await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at, released_apps) values (${held}::uuid, null, gen_random_uuid(), now(), '{friendship}')`;
      expect(await ended([loveOffer, friendshipOffer])).toEqual([true, false]);
      await sql`update platform.staff_safety_holds set released_apps = '{}' where person_id = ${held}::uuid and app_id is null`;
      expect(await ended([loveOffer, friendshipOffer])).toEqual([true, true]);

      const reported = await person(), other2 = await person();
      const reportedLove = await offer(other2, reported, "reviewing", "love"), reportedFriendship = await offer(other2, reported, "ready", "friendship");
      await sql`insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id) values ('love', 'love:nyc', 'report_0088', ${reported}::uuid)`;
      expect(await ended([reportedLove, reportedFriendship])).toEqual([true, false]);

      const erased = await person(), other3 = await person();
      const erasedOffer = await offer(erased, other3, "ready");
      await sql`update platform.people set deleted_at = now() where id = ${erased}::uuid`;
      expect(await ended([erasedOffer])).toEqual([true]);
    });

    test("platform.audit is append-only", async () => {
      await sql`insert into platform.audit (app_id, actor, action) values ('love', 'staff@x', 'reveal')`;
      expect(await sql`delete from platform.audit`.then(() => "ok", e => String(e.message))).toContain("append-only");
    });

    test("0117-0119 RLS, cross-app tag isolation, observatory denials, and exchange CHECK constraints", async () => {
      const as = (role: string, q: (tx: SQL) => Promise<any>, app?: string) => sql.begin(async tx => {
        await tx.unsafe(`set local role ${role}`);
        if (app) await tx.unsafe(`set local app.app_id = '${app}'`);
        return q(tx);
      });
      const err = (q: Promise<unknown>) => q.then(() => "ok", e => String(e.message));

      // Seed 0117 entity_tags across love, career, and ntwrk (including an agent_private tag).
      await sql`
        insert into network.entity_tags
          (app_id, member_id, entity_type, entity_id, tag_id, facet, polarity, filter_mode, privacy_scope, provenance, confidence_pm, confirmed_by_member)
        values
          ('love', 's1', 'member', 's1', 'interest:hiking', 'interest', 'has', 'soft', 'matchable', 'explicit_user', 1000, true),
          ('career', 'p1', 'member', 'p1', 'skill:typescript', 'skill', 'has', 'soft', 'matchable', 'explicit_user', 1000, true),
          ('ntwrk', 'n1', 'member', 'n1', 'interest:coffee', 'interest', 'has', 'soft', 'matchable', 'explicit_user', 1000, true),
          ('ntwrk', 'n1', 'member', 'n1', 'health:sober', 'lifestyle', 'has', 'hard', 'agent_private', 'explicit_user', 1000, true)
      `;
      // career service & observatory cannot read love tags or ntwrk tags.
      expect(await as("network_service", tx => tx`select app_id, tag_id from network.entity_tags order by tag_id`, "career"))
        .toEqual([{ app_id: "career", tag_id: "skill:typescript" }]);
      expect(await err(as("network_service", tx => tx`
        insert into network.entity_tags
          (app_id, member_id, entity_type, entity_id, tag_id, facet, polarity, filter_mode, privacy_scope, provenance, confidence_pm)
        values ('love', 's1', 'member', 's1', 'interest:cycling', 'interest', 'has', 'soft', 'matchable', 'explicit_user', 900)
      `, "career"))).toContain("row-level security");
      expect(await as("network_observatory_career", tx => tx`select app_id, tag_id from network.entity_tags order by tag_id`))
        .toEqual([{ app_id: "career", tag_id: "skill:typescript" }]);
      // No observatory role (including ntwrk and cross_app) can read agent_private tags.
      expect(await as("network_observatory", tx => tx`select tag_id from network.entity_tags order by tag_id`))
        .toEqual([{ tag_id: "interest:coffee" }]);
      expect(await as("network_observatory_ntwrk", tx => tx`select tag_id from network.entity_tags order by tag_id`))
        .toEqual([{ tag_id: "interest:coffee" }]);
      expect(await as("network_observatory_cross_app", tx => tx`select tag_id from network.entity_tags where privacy_scope = 'agent_private'`))
        .toEqual([]);
      expect((await as("network_observatory_cross_app", tx => tx`select tag_id from network.entity_tags order by tag_id`)).map((r: any) => r.tag_id))
        .not.toContain("health:sober");

      // 0117 career_gig_drafts CHECKs + observatory denial.
      await sql`insert into network.career_gig_drafts (app_id, member_id, reference, terms, staged_at)
        values ('career', 'p1', 'gig_abcdefghijklmnop', '{"title":"Site fix"}'::jsonb, now())`;
      expect(await err(sql`insert into network.career_gig_drafts (app_id, member_id, reference, terms, staged_at)
        values ('ntwrk', 'n1', 'gig_bcdefghijklmnopq', '{}'::jsonb, now())`)).toContain("check constraint");
      expect(await err(sql`insert into network.career_gig_drafts (app_id, member_id, reference, terms, staged_at)
        values ('career', 'p1', 'bad-ref', '{}'::jsonb, now())`)).toContain("check constraint");

      // 0119 external_rec_cache & external_rec_quarantine observatory denial.
      await sql`insert into platform.external_rec_cache (cache_key, city, domain, provider, audience_ceiling, items, fetched_at, expires_at)
        values ('nyc:friendship:test', 'nyc', 'friendship', 'sim', 'all_ages', '[]'::jsonb, now(), now() + interval '1 hour')`;
      await sql`insert into platform.external_rec_quarantine (key, kind, reason)
        values ('rec_bad_1', 'rec_id', 'scam')`;
      // network_observatory inherits default SELECT on schema network (schema.sql:328), so FORCE RLS hides all rows; other observatory roles get permission denied.
      expect(await as("network_observatory", tx => tx`select * from network.career_gig_drafts`)).toEqual([]);
      for (const role of ["network_observatory_career", "network_observatory_ntwrk", "network_observatory_cross_app"]) {
        expect(await err(as(role, tx => tx`select 1 from network.career_gig_drafts`)), `${role} career_gig_drafts`).toContain("permission denied");
      }
      for (const role of ["network_observatory", "network_observatory_career", "network_observatory_ntwrk", "network_observatory_cross_app"]) {
        expect(await err(as(role, tx => tx`select 1 from platform.external_rec_cache`)), `${role} external_rec_cache`).toContain("permission denied");
        expect(await err(as(role, tx => tx`select 1 from platform.external_rec_quarantine`)), `${role} external_rec_quarantine`).toContain("permission denied");
      }

      // Finding #11: love and friendship observatory roles cannot read platform.member_work_modes.
      for (const role of ["network_observatory_love", "network_observatory_friendship"]) {
        expect(await err(as(role, tx => tx`select 1 from platform.member_work_modes`)), `${role} member_work_modes`).toContain("permission denied");
      }

      // 0118 exchange_items CHECK constraints: ntwrk-only, $0 free/swap, FHA shared-roommate-only gender pref.
      expect(await err(sql`
        insert into network.exchange_items
          (id, ref, app_id, member_id, side, category, sub_category, mode, title, summary, city, price_cents, status, expires_at)
        values (gen_random_uuid(), 'EX-AAAAAAAAAAAA', 'career', 'p1', 'offering', 'items', 'items_general', 'free', 'Desk', 'Free desk', 'nyc', 0, 'active', now() + interval '7 days')
      `)).toContain("check constraint");
      expect(await err(sql`
        insert into network.exchange_items
          (id, ref, app_id, member_id, side, category, sub_category, mode, title, summary, city, price_cents, status, expires_at)
        values (gen_random_uuid(), 'EX-BBBBBBBBBBBB', 'ntwrk', 'n1', 'offering', 'items', 'items_general', 'free', 'Desk', 'Free desk', 'nyc', 500, 'active', now() + interval '7 days')
      `)).toContain("exchange_items_free_swap_zero_price");
      expect(await err(sql`
        insert into network.exchange_items
          (id, ref, app_id, member_id, side, category, sub_category, mode, title, summary, city, price_cents, status, expires_at)
        values (gen_random_uuid(), 'EX-CCCCCCCCCCCC', 'ntwrk', 'n1', 'offering', 'items', 'items_general', 'swap', 'Bike', 'Bike swap', 'nyc', 100, 'active', now() + interval '7 days')
      `)).toContain("exchange_items_free_swap_zero_price");
      // FHA shared-living gender pref refused on whole apartment and non-housing items.
      expect(await err(sql`
        insert into network.exchange_items
          (id, ref, app_id, member_id, side, category, sub_category, mode, title, summary, city, price_cents, shared_roommate_gender_pref, status, expires_at)
        values (gen_random_uuid(), 'EX-DDDDDDDDDDDD', 'ntwrk', 'n1', 'offering', 'housing', 'housing_apt', 'paid_in_person', '1BR', 'Whole 1BR', 'nyc', 250000, 'women_only', 'active', now() + interval '7 days')
      `)).toContain("exchange_items_gender_pref_shared_only");
      expect(await err(sql`
        insert into network.exchange_items
          (id, ref, app_id, member_id, side, category, sub_category, mode, title, summary, city, price_cents, shared_roommate_gender_pref, status, expires_at)
        values (gen_random_uuid(), 'EX-EEEEEEEEEEEE', 'ntwrk', 'n1', 'offering', 'items', 'items_general', 'free', 'Lamp', 'Free lamp', 'nyc', 0, 'women_only', 'active', now() + interval '7 days')
      `)).toContain("exchange_items_gender_pref_shared_only");
      // Allowed: $0 free item and shared-roommate gender preference on housing_room_shared.
      expect(await err(sql`
        insert into network.exchange_items
          (id, ref, app_id, member_id, side, category, sub_category, mode, title, summary, city, price_cents, shared_roommate_gender_pref, status, expires_at)
        values
          (gen_random_uuid(), 'EX-FFFFFFFFFFFF', 'ntwrk', 'n1', 'offering', 'items', 'items_general', 'free', 'Lamp', 'Free lamp', 'nyc', 0, null, 'active', now() + interval '7 days'),
          (gen_random_uuid(), 'EX-GGGGGGGGGGGG', 'ntwrk', 'n1', 'offering', 'housing', 'housing_room_shared', 'split_cost', 'Sunny room', 'Shared 2BR', 'nyc', 140000, 'women_only', 'active', now() + interval '7 days')
      `)).toBe("ok");
      // Cross-app isolation on exchange_items.
      expect(await as("network_service", tx => tx`select ref from network.exchange_items`, "career")).toEqual([]);
      expect(await err(as("network_observatory_career", tx => tx`select 1 from network.exchange_items`))).toContain("permission denied");
      expect(await err(as("network_observatory_love", tx => tx`select 1 from network.exchange_items`))).toContain("permission denied");
      expect((await as("network_observatory_ntwrk", tx => tx`select ref from network.exchange_items order by ref`)).map((r: any) => r.ref))
        .toEqual(["EX-FFFFFFFFFFFF", "EX-GGGGGGGGGGGG"]);

      // 0119 external_rec_feedback cross-app RLS isolation.
      await sql`
        insert into network.external_rec_feedback (app_id, member_id, rec_id, provider, domain, city, tags, action)
        values
          ('love', 's1', 'rec_love_1', 'sim', 'love', 'nyc', '{interest:hiking}', 'shown'),
          ('career', 'p1', 'rec_career_1', 'sim', 'career', 'nyc', '{skill:typescript}', 'liked')
      `;
      expect(await as("network_service", tx => tx`select app_id, rec_id from network.external_rec_feedback`, "career"))
        .toEqual([{ app_id: "career", rec_id: "rec_career_1" }]);
      expect(await as("network_observatory_career", tx => tx`select app_id, rec_id from network.external_rec_feedback`))
        .toEqual([{ app_id: "career", rec_id: "rec_career_1" }]);
    });

    test("PgPeopleStore.withLock runs distinct keys concurrently while serializing the same key", async () => {
      const store = new PgPeopleStore(dbUrl);
      try {
        let releaseA!: () => void;
        let enteredA!: () => void;
        const aEntered = new Promise<void>(r => { enteredA = r; });
        const aHold = new Promise<void>(r => { releaseA = r; });
        const events: string[] = [];

        const firstA = store.withLock("phone-a", async () => {
          events.push("a1-start");
          enteredA();
          await aHold;
          events.push("a1-end");
          return "a1";
        });
        await aEntered;

        const secondA = store.withLock("phone-a", async () => {
          events.push("a2");
          return "a2";
        });

        // A distinct key must complete while phone-a is still held.
        const bDone = await store.withLock("phone-b", async () => {
          events.push("b");
          return "b";
        });
        expect(bDone).toBe("b");
        expect(events).toEqual(["a1-start", "b"]);

        releaseA();
        expect(await Promise.all([firstA, secondA])).toEqual(["a1", "a2"]);
        expect(events).toEqual(["a1-start", "b", "a1-end", "a2"]);
      } finally {
        await store.close();
      }
    });

    test("0129 catalog: zero RLS-enabled tables lack FORCE ROW LEVEL SECURITY", async () => {
      const missingForce = await sql<{ fqname: string }[]>`
        select n.nspname || '.' || c.relname as fqname
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where c.relkind in ('r', 'p')
          and n.nspname not in ('pg_catalog', 'information_schema')
          and c.relrowsecurity = true
          and c.relforcerowsecurity = false
        order by 1
      `;
      expect(missingForce).toEqual([]);

      expect(await sql`select to_regnamespace('marketing') as schema`).toEqual([{ schema: null }]);
    });
  });
});

describe("migration file names", () => {
  test("a .sql file that does not match NNNN_name.sql is refused, not skipped", () => {
    expect(() => checkMigrationFileNames(["0126_add_thing.sql", "README.md"])).not.toThrow();
    expect(() => checkMigrationFileNames(["0126_add-thing.sql"])).toThrow(/0126_add-thing\.sql/);
    expect(() => checkMigrationFileNames(["126_add_thing.sql", "0127_Add_Thing.SQL"])).toThrow(/0127_Add_Thing\.SQL, 126_add_thing\.sql/);
  });
});
