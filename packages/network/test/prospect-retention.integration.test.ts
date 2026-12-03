import { afterAll, describe, expect, test } from "vitest";
import { computeProspectHmacHash, DAY, SimClock, type ExternalProspectConsentState } from "@thenetwork/core";
import { seedCity } from "../../../scripts/city-seed.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { NetworkService } from "../service/service.ts";

if (!pgAvailable && process.env.REQUIRE_PG === "1") throw new Error("Postgres required");

async function blockedBy(sql: SQL, blocker: number, statement: RegExp): Promise<number> {
  let blockedPid: number | undefined;
  await expect.poll(async () => {
    const rows = await sql<{ pid: number; query: string }[]>`
      select pid, query from pg_stat_activity
      where datname = current_database() and state = 'active' and ${blocker}::int = any(pg_blocking_pids(pid))
    `;
    const waiting = rows.find(row => statement.test(row.query));
    blockedPid = waiting?.pid;
    return waiting?.query;
  }, { timeout: 10_000 }).toMatch(statement);
  if (blockedPid === undefined) throw new Error("Waiting PostgreSQL backend was not observed");
  return blockedPid;
}

describe.skipIf(!pgAvailable)("external prospect retention in the Network service", () => {
  let url = "";
  let service: NetworkService | undefined;

  afterAll(async () => {
    try {
      await service?.close();
    } finally {
      if (url) await dropDb(url);
    }
  });

  test("bounds prospect deadlines by consent and purges them into temporary tombstones", async () => {
    url = await migratedDb("prospect_retention");
    const start = Date.UTC(2026, 10, 28, 12);
    const clock = new SimClock(start);
    service = new NetworkService({
      url,
      clock,
      instance: "prospect-retention",
      networks: [{ id: "slop:nyc" }],
      network: { seed: 1, maxNewPerDay: 0 },
      env: { PLATFORM_ENV: "dev" },
      log: () => {},
    });
    const { sql } = service.meetup;
    await seedCity(sql, "nyc");
    await service.start();

    const upsert = (id: string, consentState: ExternalProspectConsentState, expiresAt = start + 365 * DAY, nowMs?: number) =>
      service!.meetup.upsertExternalProspect("slop", {
        id, city: "nyc", sourcePlatform: "hinge", assignedPersonaId: "nyc-f",
        dedupeHash: id, firstName: "Synthetic", statedAge: 30, consentState, expiresAt, nowMs,
      });
    const deadlines = () => sql`
      select id, expires_at from platform.external_prospects
      where id in ('future', 'none', 'short', 'single') order by id
    `;
    const active = () => sql`select id from platform.external_prospects order by id`;
    const tombstones = () => sql`
      select dedupe_hash, reason, permanent, suppress_until
      from platform.external_prospect_suppressions order by dedupe_hash
    `;
    const tombstone = (id: string, purgedOn: number) => ({
      dedupe_hash: id, reason: "expired", permanent: false, suppress_until: new Date(start + (purgedOn + 30) * DAY),
    });

    expect(await upsert("none", "none", start + 365 * DAY, start + 180 * DAY)).toEqual({ ok: true, id: "none" });
    expect(await upsert("single", "intro_single_only")).toEqual({ ok: true, id: "single" });
    expect(await upsert("future", "intro_future_optin")).toEqual({ ok: true, id: "future" });
    expect(await upsert("short", "none", start + 4 * DAY)).toEqual({ ok: true, id: "short" });
    expect(await deadlines()).toEqual([
      { id: "future", expires_at: new Date(start + 60 * DAY) },
      { id: "none", expires_at: new Date(start + 14 * DAY) },
      { id: "short", expires_at: new Date(start + 4 * DAY) },
      { id: "single", expires_at: new Date(start + 30 * DAY) },
    ]);

    clock.set(start + DAY);
    expect(await upsert("short", "none")).toEqual({ ok: true, id: "short" });
    expect(await upsert("none", "none")).toEqual({ ok: true, id: "none" });
    expect(await deadlines()).toEqual([
      { id: "future", expires_at: new Date(start + 60 * DAY) },
      { id: "none", expires_at: new Date(start + 14 * DAY) },
      { id: "short", expires_at: new Date(start + 4 * DAY) },
      { id: "single", expires_at: new Date(start + 30 * DAY) },
    ]);

    await sql`insert into platform.external_prospects
      (id, city, source_platform, assigned_persona_id, dedupe_hash, stated_age, consent_state, expires_at, created_at, updated_at)
      values ('legacy', 'nyc', 'hinge', 'nyc-f', 'legacy', 30, 'none',
        ${new Date(start + 365 * DAY)}, ${new Date(start)}, ${new Date(start)})`;

    clock.set(start + 4 * DAY - 1);
    await service.purge();
    expect(await active()).toEqual([{ id: "future" }, { id: "legacy" }, { id: "none" }, { id: "short" }, { id: "single" }]);
    clock.set(start + 4 * DAY);
    await service.purge();
    expect(await tombstones()).toEqual([tombstone("short", 4)]);

    clock.set(start + 14 * DAY - 1);
    await service.purge();
    expect(await active()).toEqual([{ id: "future" }, { id: "legacy" }, { id: "none" }, { id: "single" }]);
    clock.set(start + 14 * DAY);
    expect(await upsert("legacy", "intro_future_optin")).toEqual({ ok: false, reason: "expired" });
    expect(await upsert("none", "intro_future_optin")).toEqual({ ok: false, reason: "expired" });
    await service.purge();
    expect(await active()).toEqual([{ id: "future" }, { id: "single" }]);
    expect(await tombstones()).toEqual([tombstone("legacy", 14), tombstone("none", 14), tombstone("short", 4)]);
    expect(await upsert("none", "none")).toEqual({ ok: false, reason: "suppressed" });

    clock.set(start + 30 * DAY);
    await service.purge();
    expect(await active()).toEqual([{ id: "future" }]);
    expect(await tombstones()).toContainEqual(tombstone("single", 30));

    clock.set(start + 44 * DAY - 1);
    await service.purge();
    expect(await tombstones()).toEqual([tombstone("legacy", 14), tombstone("none", 14), tombstone("single", 30)]);
    clock.set(start + 44 * DAY);
    await service.purge();
    expect(await tombstones()).toEqual([tombstone("single", 30)]);
    expect(await active()).toEqual([{ id: "future" }]);

    clock.set(start + 60 * DAY);
    await service.purge();
    expect(await active()).toEqual([]);
    expect(await tombstones()).toEqual([tombstone("future", 60)]);
    clock.set(start + 90 * DAY);
    await service.purge();
    expect(await tombstones()).toEqual([]);

    const phone = "+12025550143";
    const person = await service.accounts.createPerson(phone, "otp_sms", 30);
    await service.accounts.recordConsent({
      app: "slop", e164: phone, state: "opted_in", source: "web_form",
      wording: APPS.slop.consent.text, wordingVersion: APPS.slop.consent.version, at: clock.now(),
    }, person.id);
    const dedupeHash = await computeProspectHmacHash("synthetic-converted-retention-key", "hinge:converted");
    expect(await service.meetup.upsertExternalProspect("slop", {
      id: "converted", city: "nyc", sourcePlatform: "hinge", assignedPersonaId: "nyc-f",
      dedupeHash, phoneHash: service.accounts.phoneHash(phone), firstName: "Synthetic", statedAge: 30,
      facets: { interest: "chess" }, expiresAt: clock.now() + 365 * DAY, convertedMemberId: person.id,
    })).toEqual({ ok: true, id: "converted" });
    expect(await service.meetup.upsertSourcingTicket("slop", {
      id: "conversion-ticket", city: "nyc", memberId: "synthetic-sourcing-member",
      prospectId: "converted", prospectDedupeHash: dedupeHash, assignedPersonaId: "nyc-f", state: "completed",
    })).toEqual({ ok: true, id: "conversion-ticket" });

    clock.set(start + 104 * DAY - 1);
    await service.purge();
    expect(await sql`select first_name from platform.external_prospects where id = 'converted'`)
      .toEqual([{ first_name: "Synthetic" }]);
    clock.set(start + 104 * DAY);
    await service.purge();
    expect(await active()).toEqual([]);
    expect(await tombstones()).toEqual([tombstone(dedupeHash, 104)]);
    expect(await sql`
      select prospect_id, prospect_dedupe_hash, state from platform.external_sourcing_tickets where id = 'conversion-ticket'
    `).toEqual([{ prospect_id: null, prospect_dedupe_hash: dedupeHash, state: "completed" }]);
    expect((await service.accounts.personFor(phone))?.id).toBe(person.id);
    expect(await service.accounts.optedIn("slop", phone)).toBe(true);
  });

  test.each([
    { operation: "retry", waitingFor: /insert into platform\.external_prospects\b|pg_advisory_xact_lock/i },
    { operation: "sweep", waitingFor: /insert into platform\.external_prospect_suppressions\b|pg_advisory_xact_lock/i },
  ] as const)("keeps the committed retention result during an overlapping $operation", async ({ operation, waitingFor }) => {
    const raceUrl = await migratedDb(`prospect_retention_${operation}`);
    const start = Date.UTC(2026, 10, 28, 12);
    const due = start + 2 * DAY;
    const clock = new SimClock(start);
    const sql = new SQL({ url: raceUrl, max: 1 });
    const locker = new SQL({ url: raceUrl, max: 1 });
    const makeService = (instance: string) => new NetworkService({
      url: raceUrl, clock, instance,
      networks: [{ id: "slop:nyc" }],
      network: { seed: 1, maxNewPerDay: 0 },
      env: { PLATFORM_ENV: "dev" },
      log: () => {},
    });
    const first = makeService("first-prospect-retention");
    const second = makeService("overlapping-prospect-retention");
    const pending: Promise<unknown>[] = [];
    const track = <T>(work: Promise<T>): Promise<T> => {
      pending.push(work);
      void work.catch(() => {});
      return work;
    };
    const prospect = {
      id: "retention-race", dedupeHash: "retention-race", city: "nyc", sourcePlatform: "hinge",
      assignedPersonaId: "nyc-f", statedAge: 30, consentState: "none", expiresAt: due,
    } as const;
    try {
      await seedCity(sql, "nyc");
      await first.start();
      await second.start();
      expect(await first.meetup.upsertExternalProspect("slop", prospect)).toEqual({ ok: true, id: prospect.id });
      clock.set(due);
      await sql`insert into platform.external_prospect_suppressions (city, dedupe_hash, reason, permanent, suppress_until)
        values ('nyc', 'retention-lock-sentinel', 'expired', false, ${new Date(due - 1)})`;

      const { sweep, overlapping } = await locker.begin(async tx => {
        const [owner] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
        if (!owner) throw new Error("Lock owner session was unavailable");
        expect(await tx`select dedupe_hash from platform.external_prospect_suppressions
          where dedupe_hash = 'retention-lock-sentinel' for update`).toHaveLength(1);
        const sweep = track(first.purge());
        const purger = await blockedBy(sql, owner.pid, /delete from platform\.external_prospect_suppressions/i);
        if (operation === "sweep") clock.advance(DAY);
        const overlapping = operation === "retry"
          ? track(second.meetup.upsertExternalProspect("slop", { ...prospect, expiresAt: due + 40 * DAY }))
          : track(second.purge());
        await blockedBy(sql, purger, waitingFor);
        return { sweep, overlapping };
      });
      await sweep;
      const result = await overlapping;
      if (operation === "retry") expect.soft(result).toEqual({ ok: false, reason: "suppressed" });
      expect.soft(await sql`select id from platform.external_prospects where id = ${prospect.id}`).toEqual([]);
      expect(await sql`select reason, permanent, suppress_until from platform.external_prospect_suppressions
        where dedupe_hash = ${prospect.dedupeHash}`).toEqual([
        { reason: "expired", permanent: false, suppress_until: new Date(due + 30 * DAY) },
      ]);
    } finally {
      await Promise.allSettled(pending);
      try {
        await Promise.all([first.close(), second.close(), locker.close(), sql.close()]);
      } finally {
        await dropDb(raceUrl);
      }
    }
  });
});
