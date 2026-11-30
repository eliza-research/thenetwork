import { afterAll, describe, expect, test } from "vitest";
import { DAY, SimClock, type ExternalProspectConsentState } from "@thenetwork/core";
import { seedCity } from "../../../scripts/city-seed.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { NetworkService } from "../service/service.ts";

if (!pgAvailable && process.env.REQUIRE_PG === "1") throw new Error("Postgres required");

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
  });
});
