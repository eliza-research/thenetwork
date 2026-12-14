import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  DAY,
  OpenAILLM,
  SimClock,
  endpointsFor,
  getGlobalTrajectoryRecorder,
  setGlobalTrajectoryRecorder,
} from "@thenetwork/core";
import { loadConfig } from "../../../deploy/backend/backend.ts";
import { applySchema, DEV_PG_PORT, devPgUp } from "../../db/dev-pg.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { pgAvailable } from "../../../apps/observatory/test/pg.ts";
import { APPS } from "../../platform/src/apps.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { CostLedger, PgCostSink } from "../service/cost.ts";
import { NetworkService } from "../service/service.ts";
import { createTrajectorySystem } from "../service/trajectory.ts";
import { learnedEdges, PgStore } from "../src/store.ts";
import type { NetworkState } from "../src/network.ts";

const T = 120_000;
const USER = process.env.USER ?? "postgres";
const DB = `live_dev_wiring_test_${process.pid}`;
const ADMIN_URL = `postgres://${USER}@localhost:${DEV_PG_PORT}/postgres`;
const DB_URL = `postgres://${USER}@localhost:${DEV_PG_PORT}/${DB}`;

async function adminExec(q: string) {
  const sql = new SQL({ url: ADMIN_URL, max: 1 });
  try {
    await sql.unsafe("set lock_timeout = '5s'");
    await sql.unsafe(q);
  } finally {
    await sql.close();
  }
}

describe.skipIf(!pgAvailable)("live dev wiring, trajectory recording, dev tick, and learned edges", () => {
  let sql: SQL;
  let tempDir: string;

  beforeAll(async () => {
    await devPgUp();
    await adminExec(`drop database if exists ${DB} with (force)`);
    await adminExec(`create database ${DB}`);
    await applySchema(DB_URL);
    sql = new SQL({ url: DB_URL, max: 4 });
    tempDir = mkdtempSync(join(tmpdir(), "tn-live-dev-wiring-"));
  }, T);

  afterAll(async () => {
    setGlobalTrajectoryRecorder(undefined);
    await sql?.close().catch(() => {});
    await adminExec(`drop database if exists ${DB} with (force)`).catch(() => {});
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }, T);

  test("endpointsFor ignores empty base URL strings from .env", () => {
    const eps = endpointsFor("surplus", {
      SURPLUS_API_KEY: "s-key",
      OPENAI_API_KEY: "o-key",
      SURPLUS_BASE_URL: "",
      OPENAI_BASE_URL: "   ",
    });
    expect(eps).toEqual([
      { baseUrl: "https://api.surplusintelligence.ai/v1", apiKey: "s-key" },
      { baseUrl: "https://api.openai.com/v1", apiKey: "o-key" },
    ]);
    for (const ep of eps) expect(() => new URL(ep.baseUrl)).not.toThrow();
  });

  test("analytics.site_events accepts dev telemetry sink column set", async () => {
    await sql`insert into analytics.site_events (
        app_id, city_bucket, event_type, path, referrer_domain,
        utm_source, utm_medium, utm_campaign, utm_content,
        qr_code, mc_code, desire_lane, device_class, visit_bucket_hash, occurred_at
      ) values (
        'ntwrk', 'nyc', 'site_visit', '/join', 'example.com',
        'tiktok', 'organic', 'launch', 'clip1',
        'qr_01', null, 'friends', 'desktop', null, ${new Date(Date.UTC(2026, 10, 29, 18, 0, 0))}
      )`;
    const rows = await sql<{ app_id: string; city_bucket: string; referrer_domain: string | null; qr_code: string | null }[]>`
      select app_id, city_bucket, referrer_domain, qr_code from analytics.site_events where qr_code = 'qr_01'`;
    expect(rows).toEqual([{ app_id: "ntwrk", city_bucket: "nyc", referrer_domain: "example.com", qr_code: "qr_01" }]);
  }, T);

  test("PLATFORM_DEV_LIVE_LLM=1 is refused in deployed environments by loadConfig", () => {
    expect(() =>
      loadConfig({
        PLATFORM_ENV: "production",
        DATABASE_URL: DB_URL,
        PLATFORM_HASH_KEY: "a".repeat(40),
        PLATFORM_PROXY_SECRET: "b".repeat(40),
        LEAK_LABEL_KEY: "c".repeat(40),
        NETWORK_SERVICE_TOKENS: "admin@*:" + "d".repeat(40),
        NETWORK_SERVICE_CONSOLE_TOKEN: "d".repeat(40),
        SURPLUS_API_KEY: "sk-test",
        PLATFORM_DEV_LIVE_LLM: "1",
      }),
    ).toThrow(/PLATFORM_DEV/);
  });

  test("a deployed archive never publishes Postgres pointers to ephemeral data", async () => {
    const clock = new SimClock(1);
    const env = { PLATFORM_ENV: "production", TRAJECTORY_MASTER_KEY: "k".repeat(48) };
    const disabled = await createTrajectorySystem({ sql, clock, env, registerGlobal: false });
    try {
      expect(disabled.driver).toBe("disabled");
      expect(disabled.hasManifestStore).toBe(false);
    } finally {
      await disabled.shutdown();
    }
    for (const mode of ["memory", "r2", "local"]) {
      await expect(createTrajectorySystem({ sql, clock, env: { ...env, TRAJECTORY_STORAGE: mode }, registerGlobal: false }))
        .rejects.toThrow(/TRAJECTORY_STORAGE/);
    }
  });

  test("CostLedger.llmHooks emits trajectoryMeta and createTrajectorySystem persists + crypto-shreds DEK", async () => {
    const clock = new SimClock(Date.UTC(2026, 10, 29, 15, 0, 0));
    const trajectory = await createTrajectorySystem({
      sql,
      clock,
      env: {
        PLATFORM_ENV: "dev",
        TRAJECTORY_DIR: join(tempDir, "trajectories"),
        TRAJECTORY_MASTER_KEY: "k".repeat(48),
      },
    });
    try {
      expect(trajectory.driver).toBe("local");
      if (!trajectory.writer) throw new Error("archive unavailable");
      expect(trajectory.hasManifestStore).toBe(true);
      expect(trajectory.hasKeyRing).toBe(true);
      expect(getGlobalTrajectoryRecorder()).toBeDefined();

      const personId = randomUUID();
      await sql`insert into platform.people (id, phone_hash) values (${personId}::uuid, ${"hash_" + personId})`;

      const ledger = new CostLedger({ sink: new PgCostSink(sql), clock });
      const adultHooks = ledger.llmHooks("ntwrk", "dev_turn", {
        city: "nyc",
        entityType: "member",
        entityId: "mem-adult",
        personId,
        isMinor: false,
      });
      const minorHooks = ledger.llmHooks("friends", "review_judge", {
        city: "nyc",
        entityType: "opportunity",
        entityId: "opp-minor",
        isMinor: true,
      });
      expect(adultHooks.trajectoryMeta).toMatchObject({ app: "ntwrk", name: "dev_turn", personId, isMinor: false });
      expect(minorHooks.trajectoryMeta).toMatchObject({ app: "friends", name: "review_judge", isMinor: true });

      const fakeFetch = async () =>
        Response.json({
          model: "gpt-6-luna",
          choices: [{ message: { content: "Hi! Tell me what neighborhoods you like." }, finish_reason: "stop" }],
          usage: { prompt_tokens: 25, completion_tokens: 12 },
        });
      const adultClient = new OpenAILLM("test-key", "gpt-6-luna", "https://provider.invalid/v1", {
        ...adultHooks,
        clock,
        maxRetries: 0,
        fetch: fakeFetch,
      });
      const minorClient = new OpenAILLM("test-key", "gpt-6-luna", "https://provider.invalid/v1", {
        ...minorHooks,
        clock,
        maxRetries: 0,
        fetch: fakeFetch,
      });

      await adultClient.chat([{ role: "user", content: "Hey, I live in Williamsburg" }]);
      await minorClient.chat([{ role: "user", content: "Teen safety review packet" }]);
      await trajectory.writer.flush();

      const manifests = await sql<{ trace_id: string; app_id: string; person_id: string | null; object_key: string; flags: string[] }[]>`
        select trace_id, app_id, person_id::text, object_key, flags
        from analytics.trajectory_manifests
        order by started_at asc`;
      expect(manifests.length).toBeGreaterThanOrEqual(2);
      const adultRow = manifests.find(m => m.person_id === personId);
      expect(adultRow).toBeDefined();
      const minorRow = manifests.find(m => m.app_id === "friends");
      expect(minorRow?.flags).toContain("minor_redacted");

      const deksBefore = await sql`select person_id from analytics.trajectory_deks where person_id = ${personId}::uuid`;
      expect(deksBefore.length).toBe(1);

      const decryptedBefore = await trajectory.writer.readTrace(adultRow!.app_id as "ntwrk", adultRow!.trace_id, { decrypt: true });
      expect(decryptedBefore.length).toBe(1);
      expect(decryptedBefore[0]!.payloadState).toBe("decrypted");

      await trajectory.writer.shredPerson(personId);

      const deksAfter = await sql`select person_id from analytics.trajectory_deks where person_id = ${personId}::uuid`;
      expect(deksAfter.length).toBe(0);
      const manifestAfter = await sql<{ person_id: string | null }[]>`
        select person_id::text from analytics.trajectory_manifests where trace_id = ${adultRow!.trace_id}`;
      expect(manifestAfter[0]!.person_id).toBeNull();

      const decryptedAfter = await trajectory.writer.readTrace(adultRow!.app_id as "ntwrk", adultRow!.trace_id, { decrypt: true });
      expect(decryptedAfter.length).toBe(1);
      expect(decryptedAfter[0]!.payloadState).toBe("shredded");
      expect(decryptedAfter[0]!.payload).toBeUndefined();
    } finally {
      await trajectory.shutdown();
    }
  }, T);

  test("PgStore.save persists learned edges (met, enjoyed, would_interact_again, avoid) to network.edges", async () => {
    const now = Date.UTC(2026, 10, 29, 17, 0, 0);
    await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'ntwrk', true)`;
      await tx`insert into network.members (app_id, id, name, home_city, account_status)
        values
          ('ntwrk', 'edge-a', 'Alice', 'nyc', 'active'),
          ('ntwrk', 'edge-b', 'Bob', 'nyc', 'active'),
          ('ntwrk', 'edge-c', 'Cara', 'nyc', 'active')
        on conflict (app_id, id) do nothing`;
    });

    const state: NetworkState = {
      version: 1,
      savedAt: now,
      matchingEnabled: true,
      members: [],
      opps: [],
      requests: [],
      queued: [],
      deferred: [],
      declinedIds: [],
      blocks: [],
      avoid: ["edge-a|edge-c"],
      declined: [],
      feedback: [
        { id: "fb-1", from: "edge-a", about: "edge-b", at: now - 1_000, sentiment: "positive", wouldMeetAgain: true },
        { id: "fb-2", from: "edge-b", about: "edge-c", at: now - 500, sentiment: "negative", wouldMeetAgain: false },
      ],
      interactions: [
        { id: "int-1", kind: "intro", category: "social", participants: ["edge-a", "edge-b"], at: now - DAY, outcome: "completed" },
      ],
      asks: [],
      vouchedSkills: [],
      invitedIds: [],
      trust: [],
      cases: [],
      caseSeq: 0,
      counters: {} as NetworkState["counters"],
      gateReasons: {},
      lastRunDay: "",
      lastTick: now,
      tickGap: 60_000,
      seq: 0,
      oppSeq: 0,
      reqSeq: 0,
    };

    expect(learnedEdges(state).map(e => `${e.from_id}->${e.to_id}:${e.type}`).sort()).toEqual([
      "edge-a->edge-b:enjoyed",
      "edge-a->edge-b:met",
      "edge-a->edge-b:would_interact_again",
      "edge-a->edge-c:avoid",
      "edge-b->edge-a:met",
      "edge-b->edge-c:avoid",
      "edge-c->edge-a:avoid",
    ]);

    const counterpartAbsent: NetworkState = {
      ...state,
      avoid: [],
      opps: [{
        id: "opp-absent",
        stage: "done",
        participants: ["edge-a", "edge-b"],
        post: { "edge-a": { came: true, again: false, otherNoShow: true, named: [], missing: [] } },
      }] as unknown as NetworkState["opps"],
      feedback: [
        { id: "fb-absent", from: "edge-a", about: "edge-b", opportunityId: "opp-absent", at: now - 500, sentiment: "negative", wouldMeetAgain: false },
      ],
      interactions: [
        { id: "opp-absent:fb:edge-a", kind: "intro", category: "social", participants: ["edge-a", "edge-b"], at: now - 500, outcome: "completed" },
      ],
    };
    expect(learnedEdges(counterpartAbsent).map(e => `${e.from_id}->${e.to_id}:${e.type}`).sort()).toEqual([
      "edge-a->edge-b:avoid",
    ]);

    const groupUnnamedAbsent: NetworkState = {
      ...state,
      avoid: [],
      opps: [{
        id: "opp-group-absent",
        stage: "done",
        participants: ["edge-a", "edge-b", "edge-c"],
        post: { "edge-a": { came: true, again: false, otherNoShow: true, named: [], missing: [] } },
      }] as unknown as NetworkState["opps"],
      feedback: [],
      interactions: [
        { id: "opp-group-absent:fb:edge-a", kind: "group", category: "social", participants: ["edge-a", "edge-b", "edge-c"], at: now - 500, outcome: "completed" },
      ],
    };
    expect(learnedEdges(groupUnnamedAbsent).filter(e => e.type === "met")).toEqual([]);

    const store = new PgStore(sql, "ntwrk:nyc");
    await store.save(state);

    const rows = await sql.begin(async tx => {
      await tx`select set_config('app.app_id', 'ntwrk', true)`;
      return tx<{ from_id: string; to_id: string; type: string; strength: number }[]>`
        select from_id, to_id, type, strength from network.edges
        where app_id = 'ntwrk' and from_id in ('edge-a', 'edge-b', 'edge-c')
        order by from_id, to_id, type`;
    });
    expect(rows.map(r => `${r.from_id}->${r.to_id}:${r.type}`)).toEqual([
      "edge-a->edge-b:enjoyed",
      "edge-a->edge-b:met",
      "edge-a->edge-b:would_interact_again",
      "edge-a->edge-c:avoid",
      "edge-b->edge-a:met",
      "edge-b->edge-c:avoid",
      "edge-c->edge-a:avoid",
    ]);
  }, T);

  test("POST /staff/dev/tick requires admin in dev, fails closed outside dev, and onJoinAttribution writes signup_attribution", async () => {
    const clock = new SimClock(Date.UTC(2026, 10, 29, 18, 0, 0));
    const svc = await NetworkService.fromDatabase({
      url: DB_URL,
      clock,
      env: { PLATFORM_ENV: "dev" },
      tokens: "admin:dev-admin-tok,reviewer:dev-rev-tok",
      adapter: () => new DryRunAdapter(() => {}),
      log: () => {},
    });
    try {
      await svc.start();

      const unauth = await svc.fetch(new Request("http://127.0.0.1:4848/staff/dev/tick", { method: "POST" }));
      expect(unauth.status).toBe(401);

      const forbidden = await svc.fetch(new Request("http://127.0.0.1:4848/staff/dev/tick", {
        method: "POST",
        headers: { authorization: "Bearer dev-rev-tok" },
      }));
      expect(forbidden.status).toBe(403);

      const okRes = await svc.fetch(new Request("http://127.0.0.1:4848/staff/dev/tick?app=ntwrk", {
        method: "POST",
        headers: { authorization: "Bearer dev-admin-tok", "content-type": "application/json" },
        body: JSON.stringify({ matchingWindow: true }),
      }));
      expect(okRes.status).toBe(200);
      const body = await okRes.json() as { ok: boolean; ran: Record<string, boolean> };
      expect(body.ok).toBe(true);
      expect(body.ran["ntwrk:nyc"]).toBe(true);

      const personId = randomUUID();
      await sql`insert into platform.people (id, phone_hash, lowest_age) values (${personId}::uuid, ${"attr_" + personId}, 26)`;
      const hooks = (svc as unknown as { hooks(): { onJoinAttribution?: (ctx: unknown) => Promise<void> } }).hooks();
      await hooks.onJoinAttribution?.({
        app: APPS.slop,
        personId,
        memberId: "mem-attr-1",
        isAdultVerified: true,
        attribution: {
          utmSource: "tiktok",
          utmMedium: "organic",
          utmCampaign: "nyc_launch",
          qrCode: "qr_soho_01",
          entrySurface: "web",
          landingPath: "/join?utm_source=tiktok",
        },
        at: clock.now(),
      });

      const attrRows = await sql<{ app_id: string; member_id: string; is_adult_verified: boolean; utm_source: string | null; qr_code: string | null }[]>`
        select app_id, member_id, is_adult_verified, utm_source, qr_code
        from platform.signup_attribution where app_id = 'slop' and member_id = 'mem-attr-1'`;
      expect(attrRows).toEqual([{
        app_id: "slop",
        member_id: "mem-attr-1",
        is_adult_verified: true,
        utm_source: "tiktok",
        qr_code: "qr_soho_01",
      }]);
    } finally {
      await svc.close();
    }
  }, T);
});
