// spec/databaseRestore.md, "Story: Do not send a text again after a restore"
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createNetworkCoreBridge, recordContactOptOut } from "../../apps/marketing/src/network-bridge.ts";
import { PgMarketingStore } from "../../apps/marketing/src/store.ts";
import { installPendingPlatformStopQueue } from "../../packages/core/src/runtime/platform-suppression.ts";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { migrate } from "../../packages/db/migrate.ts";
import { suppressExternalProspect, upsertExternalProspect } from "../../packages/network/service/meetup-store.ts";
import { PgPeopleStore } from "../../packages/platform/src/pg-store.ts";
import { seedCity } from "../../packages/network/db/city-seed.ts";
import { keyedHash } from "../../packages/platform/src/phone.ts";
import { dropDb, migratedDb, pgAvailable } from "../../packages/platform/test/pg.ts";
import { backup } from "./backup.ts";
import { replayPrivacy } from "./privacy-replay.ts";
import { restore } from "./restore.ts";
import { backupCli } from "./test-fixture.ts";

if (!pgAvailable && process.env.REQUIRE_PG === "1") throw new Error("Postgres required");

const oldStop = "a".repeat(64);
const keptStop = "b".repeat(64);
const newStop = "c".repeat(64);
const backedUpAt = new Date("2026-11-28T07:15:00Z");
const changedAt = new Date("2026-11-29T07:15:00Z");
const marketingHashKey = "restore-marketing-stop-fixture-hash-key";
const reassignedPhone = "+12125550142";
const reassignedHash = keyedHash(marketingHashKey, `phone:${reassignedPhone}`);
const formerOwner = "313c4bf7-ddeb-4c37-92a7-952f62775311";
const settledOutboundId = "restore-stop-settled-text";

function pendingStops(db: SQL) {
  return db<{ phone_hash: string; reason: string; requested_at: Date; retry_at: Date }[]>`
    select phone_hash, reason, requested_at, retry_at from marketing.pending_platform_stops order by phone_hash
  `;
}

describe.skipIf(!pgAvailable)("Marketing STOP backup recovery", () => {
  const timeout = 180_000;
  const targets: string[] = [];
  const replayReader = `restore_stop_reader_${process.pid}`;
  let sourceUrl: string;
  let source: SQL;
  let dir: string;
  let legacyDir: string;
  let snapshot: Awaited<ReturnType<typeof pendingStops>>;
  let current: Awaited<ReturnType<typeof pendingStops>>;

  const targetUrl = (name: string) => new URL(`/restore_stop_${process.pid}_${name}`, sourceUrl).href;
  const readerUrl = (database = sourceUrl): string => {
    const url = new URL(database);
    url.username = replayReader;
    return url.href;
  };
  const restoreTo = async (name: string, options: { replayFrom?: string; sourceLost?: boolean; keepPrivileges?: boolean } = {}, fromDir = dir) => {
    const url = targetUrl(name);
    const db = new URL(url).pathname.slice(1);
    targets.push(url);
    const result = await restore({ serverUrl: new URL("/postgres", sourceUrl).href, db, dir: fromDir, ...options });
    expect(result.mismatches).toEqual([]);
    return new SQL(result.url);
  };

  beforeAll(async () => {
    sourceUrl = await migratedDb("restore_stop_queue");
    source = new SQL(sourceUrl);
    dir = await mkdtemp(join(tmpdir(), "restore-stop-queue-"));
    legacyDir = join(dir, "legacy");
    const people = new PgPeopleStore(source);
    await people.createPerson({
      id: "1ca7469d-091c-4024-9ccf-a5bdcf9f7d53", e164: "+12125550141", method: "otp_sms",
      at: backedUpAt.getTime(), lowestAge: 31, phoneHash: keptStop,
    });
    await people.createPerson({
      id: formerOwner, e164: reassignedPhone, method: "otp_sms",
      at: backedUpAt.getTime(), lowestAge: 34, phoneHash: reassignedHash,
    });
    await source`drop table marketing.pending_platform_stops`;
    const legacy = await backup({ url: sourceUrl, outDir: legacyDir, roles: false });
    expect(legacy.manifest.additionalRowCounts).not.toHaveProperty(["marketing.pending_platform_stops"]);
    await installPendingPlatformStopQueue(source);

    await source`insert into marketing.pending_platform_stops (phone_hash, reason, requested_at, retry_at)
      values (${oldStop}, 'operator_stop', ${backedUpAt}, ${backedUpAt}), (${keptStop}, 'marketing_stop', ${backedUpAt}, ${backedUpAt})`;
    await source`insert into platform.outbound (id, app_id, line, kind, fingerprint, time_zone, status,
      next_attempt_at, created_at, updated_at, sent_at, provider_message_id)
      values (${settledOutboundId}, 'love', '+12125550100', 'reply', 'fixture', 'America/New_York', 'sent',
        ${backedUpAt}, ${backedUpAt}, ${backedUpAt}, ${backedUpAt}, 'fixture-settled-receipt')`;
    snapshot = await pendingStops(source);
    const snapshotBackup = await backup({ url: sourceUrl, outDir: dir, roles: false });
    expect(snapshotBackup.manifest.additionalRowCounts?.["marketing.pending_platform_stops"]).toBe(2);
    expect(snapshotBackup.manifest.rowCounts["platform.outbound"]).toBe(1);

    await people.unsuppress(oldStop);
    await source`update marketing.pending_platform_stops set retry_at = ${changedAt} where phone_hash = ${keptStop}`;
    await source`insert into marketing.pending_platform_stops (phone_hash, reason, requested_at, retry_at)
      values (${newStop}, 'rfc8058_unsubscribe', ${changedAt}, ${changedAt})`;
    current = await pendingStops(source);
    await source.unsafe(`create role ${replayReader} login`);
    await source.unsafe(`grant execute on function pg_control_system() to ${replayReader}`);
    await source.unsafe(`grant usage on schema platform, marketing to ${replayReader}`);
    await source.unsafe(`grant select on platform.consent_events, platform.bans, platform.suppression,
      platform.erasure_ledger, platform.memberships, platform.people, platform.phone_identities, marketing.pending_platform_stops to ${replayReader}`);
    await source.unsafe(`grant network_prospect_replay_reader to ${replayReader}`);
  }, timeout);

  afterAll(async () => {
    for (const url of targets) await dropDb(url);
    if (source) {
      await source.unsafe(`drop owned by ${replayReader}`);
      await source.unsafe(`drop role ${replayReader}`);
    }
    await source?.close();
    if (sourceUrl) await dropDb(sourceUrl);
    if (dir) await rm(dir, { recursive: true, force: true });
  }, timeout);

  test("restore CLI refuses conflicting live-source and source-lost recovery modes before creating a database", async () => {
    const url = targetUrl("conflicting_modes");
    const db = new URL(url).pathname.slice(1);
    targets.push(url);
    const result = await backupCli("restore", [
      "--from", dir, "--db", db, "--keep-privileges", "--replay", "--source-lost",
    ], {
      RESTORE_DATABASE_URL: new URL("/postgres", sourceUrl).href,
      RESTORE_SOURCE_DATABASE_URL: sourceUrl,
    });
    expect(result.code, result.logs).toBe(2);
    expect(result.lines).toEqual([expect.objectContaining({
      level: "error", msg: expect.stringMatching(/--replay.*--source-lost/),
    })]);
    expect(await source`select datname from pg_database where datname = ${db}`).toEqual([]);
  }, timeout);

  test("managed replay refuses the recovered reader at its own endpoint and through a second TCP endpoint", async () => {
    // spec/databaseRestore.md, "A managed point-in-time restore reads privacy changes from the original service"
    const direct = new URL(readerUrl());
    const admin = new URL("/postgres", direct).href;
    await using proxy = createServer(inbound => {
      const upstream = createConnection({ host: direct.hostname, port: Number(direct.port) });
      inbound.pipe(upstream).pipe(inbound);
      inbound.on("close", () => upstream.destroy());
      inbound.on("error", () => upstream.destroy());
      upstream.on("close", () => inbound.destroy());
      upstream.on("error", () => inbound.destroy());
    });
    await once(proxy.listen(0, "127.0.0.1"), "listening");
    const address = proxy.address();
    if (address === null || typeof address === "string") throw new Error("expected the TCP address of the replay alias");
    const alias = new URL(direct);
    alias.hostname = address.address;
    alias.port = String(address.port);

    const wrongReaderTarget = targetUrl("managed_fork_reader");
    targets.push(wrongReaderTarget);
    for (const reader of [direct, alias]) {
      const db = new URL(wrongReaderTarget).pathname.slice(1);
      const result = await backupCli("restore", ["--from", dir, "--db", db, "--keep-privileges", "--replay", "--managed-pitr"], {
        RESTORE_DATABASE_URL: admin,
        RESTORE_SOURCE_DATABASE_URL: reader.href,
      });
      expect(result.code, result.logs).toBe(1);
      expect(result.lines.at(-1)).toMatchObject({ msg: "restore failed", error: expect.stringMatching(/reader connects to the recovered service/) });
      expect(await source`select datname from pg_database where datname = ${db}`).toEqual([]);
    }

    const url = targetUrl("managed_manifest_mismatch");
    targets.push(url);
    const db = new URL(url).pathname.slice(1);
    const result = await backupCli("restore", ["--from", dir, "--db", db, "--keep-privileges", "--replay", "--managed-pitr"], {
      RESTORE_DATABASE_URL: new URL("/postgres", alias).href,
      RESTORE_SOURCE_DATABASE_URL: direct.href,
    });
    expect(result.code, result.logs).toBe(1);
    expect(result.lines.at(-1)).toMatchObject({ msg: "restore failed", error: expect.stringMatching(/backup manifest does not match the recovered service/) });
    expect(await source`select datname from pg_database where datname = ${db}`).toEqual([]);

    const alternateAdmin = new URL(admin);
    alternateAdmin.searchParams.set("port", alias.port);
    const ambiguous = await backupCli("restore", ["--from", dir, "--db", db, "--keep-privileges", "--replay", "--managed-pitr"], {
      RESTORE_DATABASE_URL: alternateAdmin.href,
      RESTORE_SOURCE_DATABASE_URL: direct.href,
    });
    expect(ambiguous.code, ambiguous.logs).toBe(1);
    expect(ambiguous.lines.at(-1)).toMatchObject({ msg: "restore failed", error: expect.stringMatching(/without endpoint overrides/) });
    expect(await source`select datname from pg_database where datname = ${db}`).toEqual([]);
  }, timeout);

  test("a real restore runs only source-current Marketing STOPs after checking the dump", async () => {
    expect(await source`select has_table_privilege(${replayReader}::name, 'platform.outbound', 'select') as allowed`)
      .toEqual([{ allowed: false }]);
    const recovered = await restoreTo("recovered", { replayFrom: readerUrl(), keepPrivileges: true });
    try {
      expect(await pendingStops(recovered)).toEqual(current);
      expect(await recovered`select status, provider_message_id from platform.outbound where id = ${settledOutboundId}`)
        .toEqual([{ status: "sent", provider_message_id: "fixture-settled-receipt" }]);
      const bridge = createNetworkCoreBridge({ sql: recovered, clock: { now: () => changedAt.getTime() + 1_000 } });
      await bridge.retryPendingPlatformStops?.();
      expect(await recovered`select phone_hash from platform.suppression order by phone_hash`)
        .toEqual([{ phone_hash: keptStop }, { phone_hash: newStop }]);
      expect(await pendingStops(recovered)).toEqual([]);
    } finally { await recovered.close(); }
    expect(await pendingStops(source)).toEqual(current);
  }, timeout);

  test("source-backed recovery preserves permanent external prospect suppression", async () => {
    await seedCity(source, "nyc");
    const city = "nyc";
    const suppressed = "restore-prospect-suppressed";
    const samePhone = "restore-prospect-same-phone";
    const control = "restore-prospect-control";
    const upgraded = "restore-prospect-upgrade";
    const phoneHash = "d".repeat(64);
    for (const [id, hash] of [[suppressed, phoneHash], [samePhone, phoneHash], [control, "e".repeat(64)]] as const) {
      await expect(upsertExternalProspect(source, "love", {
        id, city, sourcePlatform: "hinge", assignedPersonaId: "nyc-f", dedupeHash: id, phoneHash: hash,
        firstName: "Synthetic", statedAge: 30, expiresAt: backedUpAt.getTime() + 86_400_000,
      }, backedUpAt.getTime())).resolves.toEqual({ ok: true, id });
    }
    await suppressExternalProspect(source, upgraded, null, city, "expired", backedUpAt.getTime());
    const prospectDir = join(dir, "prospects");
    await backup({ url: sourceUrl, outDir: prospectDir, roles: false });
    await suppressExternalProspect(source, suppressed, phoneHash, city, "underage");
    await suppressExternalProspect(source, upgraded, null, city, "declined");
    await suppressExternalProspect(source, "restore-prospect-temporary", null, city, "expired", changedAt.getTime());
    expect(await source`select id from platform.external_prospects order by id`).toEqual([{ id: control }]);

    const reader = new SQL(readerUrl());
    try {
      expect(await reader`select dedupe_hash from platform.external_prospect_suppressions order by dedupe_hash`)
        .toEqual([{ dedupe_hash: suppressed }, { dedupe_hash: upgraded }]);
      await expect(reader`select id from platform.external_prospects`).rejects.toThrow(/permission denied/);
      await expect(reader`update platform.external_prospect_suppressions set permanent = false`).rejects.toThrow(/permission denied/);
    } finally { await reader.close(); }
    const recovered = await restoreTo("prospects", { replayFrom: readerUrl(), keepPrivileges: true }, prospectDir);
    try {
      expect({
        contacts: await recovered`select id from platform.external_prospects order by id`,
        suppressions: await recovered`select dedupe_hash, permanent, reason, suppress_until
          from platform.external_prospect_suppressions order by dedupe_hash`,
        marketingSuppressed: await new PgMarketingStore(recovered).isPhoneHashSuppressed(phoneHash),
      }).toEqual({
        contacts: [{ id: control }],
        suppressions: [
          { dedupe_hash: suppressed, permanent: true, reason: "underage", suppress_until: null },
          { dedupe_hash: upgraded, permanent: true, reason: "declined", suppress_until: null },
        ],
        marketingSuppressed: true,
      });
      const replayed = await replayPrivacy({ sourceUrl: readerUrl(), targetUrl: targetUrl("prospects"), queuedAt: changedAt });
      expect(replayed).toMatchObject({ prospectSuppressions: 0, prospectsPurged: 0 });
    } finally { await recovered.close(); }
  }, timeout);

  test("source replay refuses a prospect grant that still filters permanent rows", async () => {
    const db = new URL(targetUrl("unscoped_prospect_reader")).pathname.slice(1);
    await source.unsafe(`grant select on platform.external_prospect_suppressions to ${replayReader}`);
    await source.unsafe(`revoke network_prospect_replay_reader from ${replayReader}`);
    try {
      await expect(restore({
        serverUrl: new URL("/postgres", sourceUrl).href,
        db, dir, keepPrivileges: true, replayFrom: readerUrl(),
      })).rejects.toThrow(/verify the replay login can read its privacy records/);
      expect(await source`select datname from pg_database where datname = ${db}`).toEqual([]);
    } finally {
      await source.unsafe(`revoke select on platform.external_prospect_suppressions from ${replayReader}`);
      await source.unsafe(`grant network_prospect_replay_reader to ${replayReader}`);
    }
  }, timeout);

  test.each(["platform.erasure_ledger", "marketing.pending_platform_stops"])(
    "a replay source without read access to %s fails before checking target creation rights", async table => {
      const db = new URL(targetUrl("missing_replay_grant")).pathname.slice(1);
      const restricted = readerUrl();
      await source.unsafe(`revoke select on ${table} from ${replayReader}`);
      try {
        await expect(restore({ serverUrl: restricted, db, dir, keepPrivileges: true, replayFrom: restricted }))
          .rejects.toThrow(/verify the replay login can read its privacy records/);
        expect(await source`select datname from pg_database where datname = ${db}`).toEqual([]);
      } finally { await source.unsafe(`grant select on ${table} to ${replayReader}`); }
    }, timeout,
  );

  test("a scratch drill keeps the snapshot STOPs after checking their row count", async () => {
    const drill = await restoreTo("drill");
    try { expect(await pendingStops(drill)).toEqual(snapshot); }
    finally { await drill.close(); }
  }, timeout);

  test("a source-lost recovery refuses unverified snapshot STOPs and still restores a dump without them", async () => {
    const result = restoreTo("lost_pending", { sourceLost: true, keepPrivileges: true }).then(async db => {
      await db.close();
      return "restored";
    });
    await expect(result).rejects.toThrow(/2 pending Marketing STOP requests without a live source/);
    const dbName = new URL(targetUrl("lost_pending")).pathname.slice(1);
    expect(await source`select datname from pg_database where datname = ${dbName}`).toEqual([]);
    const lost = await restoreTo("lost", { sourceLost: true, keepPrivileges: true }, legacyDir);
    try {
      expect(await lost`select to_regclass('marketing.pending_platform_stops') as pending`).toEqual([{ pending: null }]);
    }
    finally { await lost.close(); }
  }, timeout);

  test("recovery to a pre-queue dump installs the queue and copies current STOPs", async () => {
    const legacyTarget = await restoreTo("legacy_target", { replayFrom: sourceUrl, keepPrivileges: true }, legacyDir);
    try { expect(await pendingStops(legacyTarget)).toEqual(current); }
    finally { await legacyTarget.close(); }
  }, timeout);

  test("recovery from a pre-queue source clears runnable snapshot STOPs", async () => {
    const legacy = await restoreTo("legacy", {}, legacyDir);
    await legacy.close();
    const recovered = await restoreTo("legacy_source", { replayFrom: targetUrl("legacy"), keepPrivileges: true });
    try { expect(await pendingStops(recovered)).toEqual([]); }
    finally { await recovered.close(); }
  }, timeout);

  test("recovery refuses a new owner's pending Marketing STOP against an old phone assignment", async () => {
    const people = new PgPeopleStore(source);
    const clock = { now: () => changedAt.getTime() + 2_000 };
    await people.setPhoneHold(reassignedPhone, "recycled_number", clock.now());
    expect(await people.deleteAll(formerOwner, reassignedPhone, reassignedHash, clock.now(), true)).toBe(true);
    const newOwner = await people.createPerson({
      id: "26c58fb3-d844-41b9-a2a1-c1aee7bc2f69", e164: reassignedPhone, method: "otp_sms",
      at: clock.now(), lowestAge: 28, phoneHash: reassignedHash,
    });
    const marketing = new PgMarketingStore(source, { hashKey: marketingHashKey, clock });
    await source`alter table platform.suppression add constraint fixture_reassigned_stop_write
      check (reason <> 'operator_stop') not valid`;
    try {
      const reason = "operator_stop";
      const stop = await recordContactOptOut(marketing, createNetworkCoreBridge({ sql: source, clock }), {
        suppression: { contactHash: reassignedHash, reason, sourceChannel: "manual" },
        cancellation: { contactHash: reassignedHash, reason },
        platform: { platformPhoneHash: reassignedHash, reason },
      });
      expect(stop).toMatchObject({ suppression: { contactHash: reassignedHash }, platformSuppression: "unavailable" });
    } finally { await source`alter table platform.suppression drop constraint fixture_reassigned_stop_write`; }
    const expectedPending = await pendingStops(source);
    expect(expectedPending).toContainEqual(expect.objectContaining({ phone_hash: reassignedHash, reason: "operator_stop" }));
    const result = restoreTo("reassigned", { replayFrom: sourceUrl, keepPrivileges: true }).then(async db => {
      await db.close();
      return "restored";
    });
    await expect(result).rejects.toThrow(/phone assignment conflict in 1 pending Marketing STOP request/);
    const dbName = new URL(targetUrl("reassigned")).pathname.slice(1);
    expect(await source`select datname from pg_database where datname = ${dbName}`).toEqual([]);
    expect((await people.findPhone(reassignedPhone))?.personId).toBe(newOwner.id);
    expect(await pendingStops(source)).toEqual(expectedPending);
  }, timeout);
});

test.skipIf(!pgAvailable)("a source-backed restore preserves outbound quiet holds before backend migration", async () => {
  const sourceUrl = await migratedDb("restore_outbound_hold");
  const source = new SQL(sourceUrl);
  const dir = await mkdtemp(join(tmpdir(), "restore-outbound-hold-"));
  const dbName = (schema: string) => `restore_outbound_hold_${process.pid}_${schema}`;
  const targetUrl = (schema: string) => new URL(`/${dbName(schema)}`, sourceUrl).href;
  const queued = "meetup-no-show:restore-booking:restore-missing:0";
  const ordinary = "meetup-no-show:ordinary-booking:ordinary-missing:0";
  const uncertain = "meetup-no-show:uncertain-booking:uncertain-missing:0";
  const erased = "meetup-no-show:erased-booking:erased-missing:0";
  const fields = (sql: SQL) => sql`select id, status, attempts, next_attempt_at, in_doubt, provider_message_id,
    quiet_held, admission_context_hash, body, to_address from platform.outbound order by id`;
  try {
    for (const id of [queued, ordinary, uncertain, erased]) {
      await source`insert into platform.outbound
        (id, app_id, line, to_address, kind, body, fingerprint, time_zone, status, next_attempt_at, created_at, updated_at)
        values (${id}, 'friendship', '+12125550140', '+12125550143', 'transactional', 'Fixture text', ${id},
          'America/New_York', 'pending', ${backedUpAt}, ${backedUpAt}, ${backedUpAt})`;
    }
    await source`update platform.outbound set quiet_held = true, admission_context_hash = ${"c".repeat(64)}
      where id = ${erased}`;
    await backup({ url: sourceUrl, outDir: join(dir, "current"), roles: false });
    await source`alter table platform.outbound drop column quiet_held, drop column admission_context_hash`;
    await source`delete from public.__migrations where id = '0114_outbound_quiet_hold'`;
    await backup({ url: sourceUrl, outDir: join(dir, "legacy"), roles: false });
    await migrate(sourceUrl);

    await source`update platform.outbound set status = 'retry_scheduled', attempts = 1, next_attempt_at = ${changedAt},
      quiet_held = id = ${queued}, admission_context_hash = ${"a".repeat(64)} where id in (${queued}, ${ordinary})`;
    await source`update platform.outbound set status = 'unknown_acceptance', in_doubt = true, provider_message_id = 'fixture-receipt',
      quiet_held = true, admission_context_hash = ${"b".repeat(64)} where id = ${uncertain}`;
    await source`update platform.outbound set status = 'dropped_forgotten', body = null, to_address = null
      where id = ${erased}`;
    const current = await fields(source);

    for (const schema of ["legacy", "current"]) {
      const result = await restore({
        serverUrl: new URL("/postgres", sourceUrl).href, db: dbName(schema), dir: join(dir, schema),
        replayFrom: sourceUrl, keepPrivileges: true,
      });
      expect(result.mismatches).toEqual([]);
      expect(result.privacy?.textsTaken).toBe(4);
      const restored = new SQL(result.url);
      try {
        const expected = current.map(row => row.id === erased && schema === "current" ? { ...row, quiet_held: true } : row);
        expect(await fields(restored)).toEqual(expected);
        const applied = await migrate(result.url);
        expect(applied.applied.includes("0114_outbound_quiet_hold")).toBe(schema === "legacy");
        expect(await fields(restored)).toEqual(expected);
      } finally {
        await restored.close();
      }
    }
    expect(await fields(source)).toEqual(current);
  } finally {
    await source.close();
    await dropDb(sourceUrl);
    await dropDb(targetUrl("legacy"));
    await dropDb(targetUrl("current"));
    await rm(dir, { recursive: true, force: true });
  }
}, 180_000);
