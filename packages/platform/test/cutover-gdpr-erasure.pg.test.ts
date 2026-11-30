import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../src/apps.ts";
import { createPublicApi } from "../src/api.ts";
import { parseAttribution } from "../src/accounts.ts";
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
});
